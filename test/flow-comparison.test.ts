import { once } from "node:events";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldIO } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { BatchFramer } from "../src/core/batch-framer";

const modes = process.env.QW_COMPARE_BUDGET === "1"
  ? ["fixed", "adaptive", "budget"] as const
  : ["fixed", "adaptive", "governed"] as const;
type Mode = typeof modes[number];
const rounds = 32, perRound = 512, pauseRound = 12;
const bytes = Number(process.env.QW_COMPARE_BYTES ?? 1024);
const mixed = process.env.QW_COMPARE_BYTES === "mixed";
const slow = process.env.QW_COMPARE_SLOW === "1";
const paused = (round: number) => slow ? round % 4 === 2 : round === pauseRound;
const frames = rounds * perRound;

async function trial(mode: Mode) {
  const { FlowController } = await import("../src/core/flow-controller");
  const { attachCoherenceAdapter } = await import("../src/coherence/adapter");
  const flow = new FlowController({
    coherence: 0.8, entropyVelocity: 0.3, preferredBatchSize: 32,
    minSlice: 4, maxSlice: 32, burstBudgetBytes: 32 * 1024 ** 2,
    rateBytesPerSec: 1024 ** 3, peerIsNative: false,
  }, { adaptiveMode: mode === "fixed" ? "off" : "guarded",
    forceSliceSize: mode === "fixed" ? 16 : undefined });
  const tx = new BatchFramer({ socketByteBudget: mode === "budget" }), rx = new BatchFramer();
  const server = net.createServer(), client = new net.Socket();
  let peer: net.Socket | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushes = 0, updates = 0, drift = 0, received = 0, bad = 0;
  let drains = 0, cuts = 0, expansions = 0, adjustments = 0;
  const policies = new Set<string>();
  const tune = () => {
    const caps = flow.resolveFramerCaps(false);
    tx.setBatchTiming(flow.resolveBatchSize(false), caps.flushMs);
    tx.setFlushCaps(caps.maxBuffers, caps.maxBytes);
  };
  tx.on("backpressure", e => { flow.onBackpressure(e.queuedBytes); tune(); });
  tx.on("drain", () => { drains++; flow.onDrain(); tune(); });
  tx.on("flush", e => { flushes++; flow.handleFlushMetrics(e.bufferCount, e.totalBytes); tune(); });
  flow.on("sliceDrift", e => {
    drift++;
    if (e.reason === "backpressure") cuts++;
    if (e.reason === "drain") expansions++;
    if (e.reason === "adaptive") adjustments++;
    tune();
  });
  tune();
  const adapter = mode === "governed" ? attachCoherenceAdapter(tx, flow, {
    mode: "enforce", minUpdateMs: 20,
    emit: () => {
      updates++;
      policies.add(flow.getDiagnostics().governance?.mode ?? "absent");
    },
  }) : undefined;
  const sent = new Float64Array(frames);
  const latencies: number[] = [];
  const payloads = Array.from({ length: frames }, (_, i) => {
    const b = Buffer.alloc(mixed ? [256,1024,4096][i % 3] : bytes, i % 251);
    b.writeUInt32BE(i);
    return b;
  });
  let delivered: () => void = () => {};
  rx.on("message", message => {
    const id = received++;
    if (!payloads[id]?.equals(message)) {
      if (bad++ < 3) console.error({ mode, id, actual: message.readUInt32BE(), bytes: message.length });
    }
    if (!paused(Math.floor(id / perRound))) latencies.push(performance.now() - sent[id]);
    if (received % perRound === 0) delivered();
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const accepted = once(server, "connection");
    client.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
    peer = (await accepted)[0] as net.Socket;
    peer.on("data", chunk => rx.push(chunk));
    client.setNoDelay();
    tx.attachSocket(client);
    const rss = process.memoryUsage.rss();
    let peak = rss, resumed = 0, catchup = 0, pauseMs = 0;
    const cpu = process.cpuUsage(), start = performance.now();
    for (let round = 0; round < rounds; round++) {
      const done = new Promise<void>(resolve => { delivered = resolve; });
      if (paused(round)) {
        peer.pause();
        const pauseStart = performance.now();
        timer = setTimeout(() => {
          resumed = performance.now();
          pauseMs += resumed - pauseStart;
          peer!.resume();
        }, slow ? 20 : 50);
      }
      for (let j = 0; j < perRound; j++) {
        const id = round * perRound + j;
        sent[id] = performance.now();
        const pending = flow.enqueue(payloads[id], tx);
        if (pending) await pending;
        if (j % 64 === 63) await yieldIO();
      }
      await flow.flushPending(tx);
      await Promise.race([done, new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error(mode + " stalled after " + received + " frames")), 3000);
      })]);
      clearTimeout(watchdog);
      if (paused(round)) catchup = Math.max(catchup, performance.now() - resumed);
      peak = Math.max(peak, process.memoryUsage.rss());
    }
    const elapsed = performance.now() - start, usage = process.cpuUsage(cpu);
    const diag = flow.getDiagnostics();
    latencies.sort((a,b) => a-b);
    expect(diag.totalFlushes).toBe(flushes);
    if (mode === "governed") {
      expect(updates).toBeGreaterThan(0);
      expect(policies.has("absent")).toBe(false);
    }
    if (mode === "adaptive" || mode === "budget") expect(diag.adaptive?.mode).toBe("guarded");
    if (mode === "fixed") expect(drift).toBe(0);
    expect([received, bad]).toEqual([frames, 0]);
    const wireBytes = payloads.reduce((sum, payload) => sum + payload.length + 4, 0);
    const excessPct = 100 * (diag.totalBytes / wireBytes - 1);
    expect(diag.totalBytes - tx.getStats().requeuedBytes).toBe(wireBytes);
    return { mode, excessPct, fps: frames * 1000 / elapsed, activeFps: frames * 1000 / (elapsed - pauseMs),
      p95: latencies[Math.floor(latencies.length * .95)],
      p99: latencies[Math.floor(latencies.length * .99)],
      cpuMs: (usage.user + usage.system) / 1000, rssGrowthMiB: (peak - rss) / 1024 ** 2,
      pauseMs, catchup, flushes, counted: diag.totalFlushes, drift, updates,
      cuts, expansions, adjustments, drains, pressure: diag.backpressureEvents, policies: [...policies].join(",") };
  } finally {
    clearTimeout(watchdog);
    clearTimeout(timer);
    adapter?.stop();
    tx.detachSocket();
    client.destroy();
    peer?.destroy();
    server.close();
  }
}

it.runIf(process.env.QW_COMPARE === "1")("compares TCP framing modes", async () => {
  if (!mixed && ![256, 1024, 4096].includes(bytes)) throw new Error("Use 256, 1024, 4096 or mixed");
  console.info({ bytes: mixed ? "mixed" : bytes, slow });
  vi.stubEnv("QWORMHOLE_TRANSPORT_COHERENCE", "1");
  try {
    for (const mode of modes) await trial(mode);
    const results: Awaited<ReturnType<typeof trial>>[] = [];
    for (let i = 0; i < 6; i++) {
      for (const j of (i < 3 ? [0,1,2] : [2,1,0])) {
        results.push(await trial(modes[(i+j) % 3]));
      }
    }
    for (const mode of modes) {
      const rows = results.filter(r => r.mode === mode);
      const median = (key: keyof typeof rows[number]) => {
        const values = rows.map(r => Number(r[key])).sort((a,b) => a-b);
        return +((values[2]+values[3])/2).toFixed(3);
      };
      console.info(mode, Object.fromEntries(Object.keys(rows[0]).slice(1,-1)
        .map(key => [key, median(key as keyof typeof rows[number])])), rows.map(r => r.policies));
    }
  } finally {
    vi.unstubAllEnvs();
  }
}, 60000);
