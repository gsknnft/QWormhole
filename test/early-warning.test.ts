import net from "node:net";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldIO } from "node:timers/promises";
import { expect, it } from "vitest";
import { BatchFramer } from "../src/core/batch-framer";
import { computeTransportCoherence } from "../src/core/transport-coherence";

type Sample = { timestamp: number; queued: number; frames: number; bytes: number };
type Trace = { samples: Sample[]; pressure?: number };
type Detector = (window: Sample[]) => number;
const history = 32, horizon = 16;

function intervals(window: Sample[]) {
  return window.slice(1).map((s, i) => s.timestamp - window[i].timestamp);
}

// Score only completed flushes. Never include the write that returned false.
function scores(samples: Sample[], detect: Detector) {
  return samples.slice(history - 1).map((s, i) => ({
    time: s.timestamp, value: detect(samples.slice(i, i + history)),
  }));
}

function maxima(values: number[]) {
  const result: number[] = [];
  for (let i = horizon; i <= values.length; i += horizon)
    result.push(Math.max(...values.slice(i - horizon, i)));
  return result;
}

function percentile(values: number[], p: number) {
  if (!values.length) return null;
  return [...values].sort((a,b) => a-b)[Math.ceil(p * values.length) - 1];
}

function assess(calibration: Trace[], healthy: Trace[], stalled: Trace[], detect: Detector) {
  const blocks = (traces: Trace[]) => traces.flatMap(t => maxima(scores(t.samples, detect).map(s => s.value)));
  const threshold = percentile(blocks(calibration), 0.95);
  if (threshold === null || !Number.isFinite(threshold)) throw Error("Missing calibration");
  const controls = blocks(healthy);
  const leads: number[] = [], distances: number[] = [];
  let earlyAlarms = 0, priorBlocks = 0;
  for (const trace of stalled) {
    if (trace.pressure === undefined) continue;
    const values = scores(trace.samples, detect);
    const prior = maxima(values.slice(0, -horizon).map(s => s.value));
    priorBlocks += prior.length;
    earlyAlarms += prior.filter(v => v > threshold).length;
    const last = values.slice(-horizon);
    const hit = last.findIndex(s => s.value > threshold);
    if (hit >= 0) {
      distances.push(last.length - hit);
      leads.push((trace.pressure - last[hit].time) * 1000);
    }
  }
  return { threshold, healthyAlerts: controls.filter(v => v > threshold).length,
    healthyBlocks: controls.length, earlyAlarms, priorBlocks, hits: leads.length,
    medianLeadFlushes: percentile(distances, 0.5), medianLeadUs: percentile(leads, 0.5) };
}

it("excludes future samples and counts warnings outside the horizon separately", () => {
  const trace = (spikes: number[]): Trace => ({
    samples: Array.from({ length: 79 }, (_, i) => ({
      timestamp: i + 1, queued: Number(spikes.includes(i)), frames: 1, bytes: 100,
    })),
  });
  const detect = (w: Sample[]) => w[w.length - 1].queued;
  const prefix = trace([]).samples.slice(0, 48);
  expect(scores(trace([48, 70]).samples, detect).slice(0, 17)).toEqual(scores(prefix, detect));
  const result = assess([trace([])], [trace([32, 33])], [
    { ...trace([31]), pressure: 80 }, { ...trace([63, 78]), pressure: 80 },
  ], detect);
  expect(result).toMatchObject({ healthyAlerts: 1, healthyBlocks: 3, hits: 1,
    medianLeadUs: 16000, medianLeadFlushes: 16, priorBlocks: 4, earlyAlarms: 1 });
});

async function capture(seed: number, stall: boolean): Promise<Trace> {
  const server = net.createServer();
  const client = new net.Socket();
  const tx = new BatchFramer({ batchSize: 32, flushIntervalMs: 0 });
  const rx = new BatchFramer();
  const samples: Sample[] = [];
  let pressure: number | undefined;
  let peer: net.Socket | undefined;
  let sent = 0, received = 0, errors = 0;
  let safety: ReturnType<typeof setTimeout> | undefined;
  const pauseAt = 96 + (seed * 19) % 64;
  const payload = Buffer.alloc(1020);
  rx.on("message", data => {
    if (data.length !== payload.length || data.readUInt32BE() !== received) errors++;
    received++;
  });
  tx.on("backpressure", () => {
    pressure ??= performance.now();
    peer?.resume();
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const accepted = once(server, "connection");
    client.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
    peer = (await accepted)[0] as net.Socket;
    peer.on("data", chunk => rx.push(chunk));
    const ended = once(peer, "end");
    client.setNoDelay();
    tx.attachSocket(client);
    for (let i = 0; i < 1024; i++) {
      if (stall && i === pauseAt) {
        peer.pause();
        safety = setTimeout(() => peer?.resume(), 2000);
      }
      const frames = seed % 2 === 0 ? 8 : [4, 8, 6, 10][(i + seed) % 4];
      for (let j = 0; j < frames; j++) {
        payload.writeUInt32BE(sent++);
        tx.encodeToBatch(payload);
      }
      await tx.flushBatch();
      if (pressure !== undefined) break;
      samples.push({ timestamp: performance.now(), queued: client.writableLength,
        frames, bytes: frames * 1024 });
      await yieldIO();
    }
    // Require the intended treatment. An unstalled control hitting pressure
    // or a stalled trace without an event must not become a mislabeled example.
    if (stall) expect(samples.length).toBeGreaterThanOrEqual(pauseAt);
    expect(pressure !== undefined).toBe(stall);
    peer.resume();
    while (tx.pendingBatchSize) await tx.flushBatch();
    client.end();
    await ended;
    expect([received, errors]).toEqual([sent, 0]);
    return { samples, pressure };
  } finally {
    clearTimeout(safety);
    tx.detachSocket();
    client.destroy();
    peer?.destroy();
    server.close();
  }
}

it.runIf(process.env.QW_EARLY_WARNING === "1")("compares causal warnings on TCP traces", async () => {
  const { computeSpectralNegentropyIndex } = await import("../../coherence/src/governance/coherence-density");
  const detectors: Record<string, Detector> = {
    queueBytes: w => w[w.length - 1].queued,
    intervalCV: w => {
      const dt = intervals(w);
      const mean = dt.reduce((s,v) => s+v, 0) / dt.length;
      return Math.sqrt(dt.reduce((s,v) => s + (v-mean)**2, 0) / dt.length) / Math.max(mean, 1e-9);
    },
    persistenceLoss: w => 1 - computeTransportCoherence({
      flushHistory: w, sliceHistory: [], backpressureHistory: [],
    }).transportSPI,
    spectralRise: w => computeSpectralNegentropyIndex(intervals(w)).score,
    spectralLoss: w => 1 - computeSpectralNegentropyIndex(intervals(w)).score,
  };
  const calibration: Trace[] = [], healthy: Trace[] = [], stalled: Trace[] = [];
  for (let i = 0; i < 6; i++) calibration.push(await capture(i, false));
  for (let i = 6; i < 22; i++) {
    for (const stall of (i % 4 < 2 ? [true, false] : [false, true])) {
      (stall ? stalled : healthy).push(await capture(i, stall));
    }
  }
  console.info("pressure events", { calibration: calibration.filter(t => t.pressure).length,
    healthy: healthy.filter(t => t.pressure).length, stalled: stalled.filter(t => t.pressure).length });
  for (const [name, detect] of Object.entries(detectors)) {
    const result = assess(calibration, healthy, stalled, detect);
    expect(result.healthyBlocks).toBe(992);
    const windows = calibration.flatMap(t => t.samples.slice(history - 1, 160)
      .map((_, i) => t.samples.slice(i, i + history)));
    const timings = Array.from({ length: 9 }, () => {
      const start = performance.now();
      let sum = 0;
      for (const w of windows) sum += detect(w);
      const elapsed = performance.now() - start;
      expect(Number.isFinite(sum)).toBe(true);
      return elapsed * 1000 / windows.length;
    });
    console.info("warning", JSON.stringify({ name, ...result, computeUs: percentile(timings, 0.5) }));
  }
}, 90000);
