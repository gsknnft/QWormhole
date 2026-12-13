import { once } from "node:events";
import net from "node:net";
import { afterAll, expect, it, vi } from "vitest";
import { deriveTransportGovernancePolicy } from "../src/core/transport-governance-policy";
import { BatchFramer } from "../src/core/batch-framer";

vi.stubEnv("QWORMHOLE_TRANSPORT_COHERENCE", "1");
vi.stubEnv("QWORMHOLE_ADAPTIVE_SLICES", "0");
afterAll(() => vi.unstubAllEnvs());

async function controller() {
  const { FlowController } = await import("../src/core/flow-controller");
  return new FlowController({
    coherence: 0.8, entropyVelocity: 0.3, preferredBatchSize: 64,
    minSlice: 4, maxSlice: 64, burstBudgetBytes: 262144,
    rateBytesPerSec: 10485760, peerIsNative: false,
  });
}

it("expires pressure by flush sequence even when timestamps tie", async () => {
  const flow = await controller();
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const recent = () => flow.getDiagnostics().transportCoherence!.sampleCount.backpressure;
    flow.handleFlushMetrics(1, 100);
    flow.onBackpressure(100);
    for (let i = 0; i < 63; i++) flow.handleFlushMetrics(1, 100);
    expect(recent()).toBe(1);
    flow.handleFlushMetrics(1, 100);
    expect(recent()).toBe(0);
    expect(flow.getDiagnostics().backpressureHistory).toEqual([1000]);
    flow.onBackpressure(200);
    expect(recent()).toBe(1);
    await flow.snapshot(undefined, { reset: true });
    expect(recent()).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

it("delivers ordered TCP frames and clears an injected burst after healthy flushes", async () => {
  const flow = await controller();
  const tx = new BatchFramer({ batchSize: 64, flushIntervalMs: 0 });
  const rx = new BatchFramer();
  const server = net.createServer();
  const client = new net.Socket();
  let peer: net.Socket | undefined;
  const received: number[] = [];
  const batches = 160, count = 16, bytes = 256;
  rx.on("message", frame => received.push(frame.readUInt32BE()));
  let flushes = 0;
  const pressureAt: number[] = [];
  tx.on("flush", ({ bufferCount, totalBytes }) => {
    flushes++;
    flow.handleFlushMetrics(bufferCount, totalBytes);
  });
  tx.on("backpressure", ({ queuedBytes }) => {
    pressureAt.push(flushes);
    flow.onBackpressure(queuedBytes);
  });
  tx.on("drain", () => flow.onDrain());
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connection = once(server, "connection");
    client.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
    const [socket] = await connection;
    peer = socket as net.Socket;
    peer.on("data", chunk => rx.push(chunk));
    const ended = once(peer, "end");
    tx.attachSocket(client);
    const started = performance.now();
    for (let i = 0; i < batches; i++) {
      for (let j = 0; j < count; j++) {
        const payload = Buffer.alloc(bytes);
        payload.writeUInt32BE(i * count + j);
        tx.encodeToBatch(payload);
      }
      await tx.flushBatch();
      if (i >= 64) await new Promise<void>(resolve => setImmediate(resolve));
      if (i === 15) {
        for (let j = 0; j < 8; j++) flow.onBackpressure(4096);
        flow.onDrain();
      }
    }
    client.end();
    await ended;
    const elapsed = performance.now() - started;
    expect(received).toEqual(Array.from({ length: batches * count }, (_, i) => i));
    const snapshot = flow.getDiagnostics();
    console.info({ frames: received.length, elapsedMs: elapsed, realPressure: pressureAt.length, recent: snapshot.transportCoherence?.sampleCount });
    expect(snapshot.backpressureHistory.length).toBeGreaterThanOrEqual(8);
    expect(snapshot.transportCoherence?.sampleCount.flushes).toBe(64);
    // Local socket pressure varies by OS. Compare with observed events only.
    const recent = pressureAt.filter(at => at > flushes - 64);
    expect(snapshot.transportCoherence?.sampleCount.backpressure).toBe(Math.min(64, recent.length));
  } finally {
    tx.detachSocket();
    client.destroy();
    peer?.destroy();
    server.close();
  }
});

it("allows throughput policy to recover after sustained pressure stops", async () => {
  const flow = await controller();
  let now = 10000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const policy = () => deriveTransportGovernancePolicy({
    ...flow.getDiagnostics().transportCoherence,
    gamma: 1, entropy: 0.1, confidence: 0.9, coherenceDensity: 0.9,
    structuralPersistence: 0.9, metastability: 0.1,
  });
  try {
    for (let i = 0; i < 192; i++) {
      now += 2;
      flow.handleFlushMetrics(16, 4096);
      flow.onBackpressure(4096);
    }
    const stressed = policy();
    flow.onDrain();
    for (let i = 0; i < 64; i++) {
      now += 2;
      flow.handleFlushMetrics(16, 4096);
    }
    expect(stressed.mode).not.toBe("throughput");
    expect(policy().mode).toBe("throughput");
    expect(flow.getDiagnostics().backpressureEvents).toBe(192);
  } finally {
    clock.mockRestore();
  }
});

it("reports auto and controller flushes exactly once to coherence", async () => {
  const flow = await controller();
  const framer = new BatchFramer({ batchSize: 2, flushIntervalMs: 0 });
  framer.setFlushHandler(buffers => buffers.reduce((n, b) => n + b.length, 0));
  framer.on("flush", e => flow.handleFlushMetrics(e.bufferCount, e.totalBytes));
  const sizes: number[] = [];
  flow.on("flush", e => sizes.push(e.bytes));
  framer.encodeToBatch(Buffer.alloc(12));
  framer.encodeToBatch(Buffer.alloc(12));
  framer.encodeToBatch(Buffer.alloc(12));
  await flow.flushPending(framer);
  expect(sizes).toEqual([32, 16]);
  const diag = flow.getDiagnostics();
  expect(diag.totalBytes).toBe(48);
  expect(diag.totalFlushes).toBe(2);
  expect(diag.transportCoherence?.sampleCount.flushes).toBe(2);
  framer.reset();
});
