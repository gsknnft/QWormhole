import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { QWormholeRuntime } from "../src/core/runtime";

type PathName = "rest" | "sse" | "qwormhole";
type Topology = "loopback" | "lan" | "wan";

interface Options {
  role: "server" | "client";
  node: string;
  peer: string;
  host: string;
  httpPort: number;
  qwPort: number;
  samples: number;
  timeoutMs: number;
  payloadBytes: number;
  topology: Topology;
  output?: string;
}

interface Probe {
  version: "qwormhole-validation-probe-v1";
  runId: string;
  probeId: string;
  sample: number;
  payload: string;
  payloadHash: string;
  token: string;
}

interface Ack {
  version: "qwormhole-validation-probe-v1";
  runId: string;
  probeId: string;
  sample: number;
  payload: string;
  payloadHash: string;
  transport: PathName;
  serverReceivedAt: number;
  serverSentAt: number;
}

interface Sample {
  sample: number;
  probeId: string;
  transport: PathName;
  ok: boolean;
  elapsedMs?: number;
  payloadBytes: number;
  payloadHash: string;
  serverReceivedAt?: number;
  serverSentAt?: number;
  error?: string;
}

const MAX_BODY = 128 * 1024;
const PATHS: PathName[] = ["rest", "sse", "qwormhole"];

function readOptions(args: string[]): Options {
  const map = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--" || !args[i].startsWith("--")) continue;
    const [key, inline] = args[i].slice(2).split("=", 2);
    const value = inline ?? args[++i];
    map.set(key, value);
  }
  if (map.has("help")) {
    console.log("QWormhole two-node validator\n  server: --role server --node pi5 --host 0.0.0.0\n  client: --role client --node workstation --peer pi5 --host 10.0.0.186 --topology lan\n  env: QWORMHOLE_VALIDATION_TOKEN (32+ characters)");
    process.exit(0);
  }
  const role = map.get("role");
  if (role !== "server" && role !== "client") throw new Error("--role must be server or client");
  const topology = (map.get("topology") ?? "lan") as Topology;
  if (!["loopback", "lan", "wan"].includes(topology)) throw new Error("--topology must be loopback, lan, or wan");
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = Number(map.get(key) ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${key} must be ${min}..${max}`);
    return value;
  };
  return {
    role,
    topology,
    node: map.get("node") ?? (role === "server" ? "responder" : "initiator"),
    peer: map.get("peer") ?? (role === "server" ? "initiator" : "responder"),
    host: map.get("host") ?? "127.0.0.1",
    httpPort: integer("http-port", 9102, 1, 65535),
    qwPort: integer("qw-port", 9101, 1, 65535),
    samples: integer("samples", 30, 1, 500),
    timeoutMs: integer("timeout-ms", 5_000, 100, 60_000),
    payloadBytes: integer("payload-bytes", 1024, 16, 64 * 1024),
    output: map.get("output"),
  };
}

function getToken(): string {
  const token = process.env.QWORMHOLE_VALIDATION_TOKEN ?? "";
  if (token.length < 32) throw new Error("QWORMHOLE_VALIDATION_TOKEN must contain at least 32 characters");
  return token;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameSecret = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const decode = (value: unknown) => Buffer.isBuffer(value) ? value.toString("utf8") : String(value);

function validProbe(value: unknown, token: string): value is Probe {
  if (!value || typeof value !== "object") return false;
  const p = value as Partial<Probe>;
  return p.version === "qwormhole-validation-probe-v1" &&
    typeof p.runId === "string" && typeof p.probeId === "string" &&
    typeof p.sample === "number" && typeof p.payload === "string" &&
    typeof p.payloadHash === "string" && typeof p.token === "string" &&
    sameSecret(p.token, token) && hash(p.payload) === p.payloadHash;
}

function ack(probe: Probe, transport: PathName): Ack {
  const serverReceivedAt = Date.now();
  return {
    version: probe.version,
    runId: probe.runId,
    probeId: probe.probeId,
    sample: probe.sample,
    payload: probe.payload,
    payloadHash: probe.payloadHash,
    transport,
    serverReceivedAt,
    serverSentAt: Date.now(),
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY) throw new Error("request body too large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function authorized(req: IncomingMessage, token: string): boolean {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") && sameSecret(auth.slice(7), token);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function serve(options: Options, token: string): Promise<void> {
  const streams = new Set<ServerResponse>();
  const qw = new QWormholeRuntime<Buffer>({ forceTs: true, detectNative: false });
  qw.on("message", async message => {
    try {
      const probe = JSON.parse(decode(message));
      if (validProbe(probe, token)) await qw.send(Buffer.from(JSON.stringify(ack(probe, "qwormhole"))));
    } catch { /* invalid frames are silently dropped */ }
  });
  qw.on("error", error => console.error("[qwormhole]", error));
  await qw.listen(options.qwPort, options.host);

  const http = createServer(async (req, res) => {
    if (!authorized(req, token)) return sendJson(res, 401, { ok: false, error: "unauthorized" });
    try {
      if (req.method === "GET" && req.url === "/health") return sendJson(res, 200, { ok: true, node: options.node });
      if (req.method === "GET" && req.url === "/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.flushHeaders();
        res.write(": connected\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (req.method === "POST" && (req.url === "/probe" || req.url === "/publish")) {
        const probe = await readJson(req);
        if (!validProbe(probe, token)) return sendJson(res, 400, { ok: false, error: "invalid probe" });
        const transport = req.url === "/probe" ? "rest" : "sse";
        const receipt = ack(probe, transport);
        if (transport === "sse") {
          const frame = `event: probe\ndata: ${JSON.stringify(receipt)}\n\n`;
          for (const stream of streams) stream.write(frame);
        }
        return sendJson(res, 200, transport === "rest" ? receipt : { ok: true, probeId: probe.probeId });
      }
      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.httpPort, options.host, resolve);
  });
  console.log(`validation responder ${options.node}: HTTP ${options.host}:${options.httpPort}, QWormhole ${options.host}:${options.qwPort}`);
  console.log("authenticated experiment only; keep both ports private/LAN-scoped");

  const shutdown = async () => {
    for (const stream of streams) stream.end();
    await qw.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function makeProbe(runId: string, sample: number, bytes: number, token: string): Probe {
  const payload = `${runId}:${sample}:`.padEnd(bytes, "q").slice(0, bytes);
  return {
    version: "qwormhole-validation-probe-v1",
    runId,
    probeId: randomUUID(),
    sample,
    payload,
    payloadHash: hash(payload),
    token,
  };
}

function timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

function verify(receipt: Ack, probe: Probe, transport: PathName): void {
  if (receipt.probeId !== probe.probeId || receipt.runId !== probe.runId ||
      receipt.sample !== probe.sample || receipt.payload !== probe.payload ||
      receipt.payloadHash !== probe.payloadHash || receipt.transport !== transport) {
    throw new Error(`${transport} acknowledgement does not match the frozen probe`);
  }
}

async function startSse(url: string, authorization: string, signal: AbortSignal, onReceipt: (ack: Ack) => void): Promise<void> {
  const response = await fetch(url, { headers: { authorization }, signal });
  if (!response.ok || !response.body) throw new Error(`SSE returned ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  void (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      let end = buffered.indexOf("\n\n");
      while (end >= 0) {
        const frame = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const data = frame.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
        if (data) {
          try { onReceipt(JSON.parse(data) as Ack); } catch { /* malformed event */ }
        }
        end = buffered.indexOf("\n\n");
      }
    }
  })().catch(error => { if (!signal.aborted) console.error("[sse]", error); });
}

function waiter(map: Map<string, { resolve: (value: Ack) => void; reject: (error: Error) => void }>, id: string): Promise<Ack> {
  return new Promise((resolve, reject) => map.set(id, { resolve, reject }));
}

async function runClient(options: Options, token: string): Promise<void> {
  const base = `http://${options.host}:${options.httpPort}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const runId = randomUUID();
  const samples: Sample[] = [];
  const qwWaiters = new Map<string, { resolve: (value: Ack) => void; reject: (error: Error) => void }>();
  const sseWaiters = new Map<string, { resolve: (value: Ack) => void; reject: (error: Error) => void }>();
  const settle = (map: typeof qwWaiters, receipt: Ack) => {
    const pending = map.get(receipt.probeId);
    if (pending) { map.delete(receipt.probeId); pending.resolve(receipt); }
  };

  const qw = new QWormholeRuntime<Buffer>({ forceTs: true, detectNative: false });
  qw.on("message", message => {
    try { settle(qwWaiters, JSON.parse(decode(message)) as Ack); } catch { /* malformed */ }
  });
  qw.on("error", error => console.error("[qwormhole]", error));
  await timeout(qw.connect(`${options.host}:${options.qwPort}`), options.timeoutMs, "QWormhole connect");

  const abort = new AbortController();
  await timeout(startSse(`${base}/events`, headers.authorization, abort.signal, receipt => settle(sseWaiters, receipt)), options.timeoutMs, "SSE connect");

  try {
    for (let index = 0; index < options.samples; index += 1) {
      const probe = makeProbe(runId, index, options.payloadBytes, token);
      const order = index % 3 === 0 ? PATHS : index % 3 === 1 ? [PATHS[1], PATHS[2], PATHS[0]] : [PATHS[2], PATHS[0], PATHS[1]];
      for (const transport of order) {
        const started = performance.now();
        try {
          let receipt: Ack;
          if (transport === "rest") {
            const response = await timeout(fetch(`${base}/probe`, { method: "POST", headers, body: JSON.stringify(probe) }), options.timeoutMs, "REST");
            if (!response.ok) throw new Error(`REST returned ${response.status}`);
            receipt = await response.json() as Ack;
          } else if (transport === "sse") {
            const awaiting = waiter(sseWaiters, probe.probeId);
            const response = await timeout(fetch(`${base}/publish`, { method: "POST", headers, body: JSON.stringify(probe) }), options.timeoutMs, "SSE publish");
            if (!response.ok) throw new Error(`SSE publish returned ${response.status}`);
            receipt = await timeout(awaiting, options.timeoutMs, "SSE receipt");
          } else {
            const awaiting = waiter(qwWaiters, probe.probeId);
            await qw.send(Buffer.from(JSON.stringify(probe)));
            receipt = await timeout(awaiting, options.timeoutMs, "QWormhole receipt");
          }
          verify(receipt, probe, transport);
          samples.push({ sample: index, probeId: probe.probeId, transport, ok: true, elapsedMs: performance.now() - started, payloadBytes: Buffer.byteLength(probe.payload), payloadHash: probe.payloadHash, serverReceivedAt: receipt.serverReceivedAt, serverSentAt: receipt.serverSentAt });
        } catch (error) {
          samples.push({ sample: index, probeId: probe.probeId, transport, ok: false, payloadBytes: Buffer.byteLength(probe.payload), payloadHash: probe.payloadHash, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  } finally {
    abort.abort();
    await qw.close();
  }

  const summarize = (transport: PathName) => {
    const selected = samples.filter(sample => sample.transport === transport);
    const times = selected.filter(sample => sample.ok).map(sample => sample.elapsedMs!).sort((a, b) => a - b);
    const percentile = (value: number) => times.length ? times[Math.min(times.length - 1, Math.ceil(value * times.length) - 1)] : null;
    return {
      sent: selected.length,
      acknowledged: times.length,
      failed: selected.length - times.length,
      acknowledgementRate: selected.length ? times.length / selected.length : 0,
      latencyMs: { p50: percentile(0.5), p95: percentile(0.95), max: times.at(-1) ?? null },
      bytesAcknowledged: times.length * options.payloadBytes,
    };
  };

  const report = {
    schema: "qwormhole-two-node-validation-v1",
    runId,
    measuredAt: new Date().toISOString(),
    initiator: options.node,
    responder: options.peer,
    endpoint: options.host,
    topology: options.topology,
    clockModel: "client monotonic RTT; server wall-clock is diagnostic only; cross-node clock offset unknown",
    payloadBytes: options.payloadBytes,
    requestedSamplesPerPath: options.samples,
    order: "rotating",
    summary: Object.fromEntries(PATHS.map(path => [path, summarize(path)])),
    samples,
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (options.output) await writeFile(options.output, json, "utf8");
  process.stdout.write(json);
  if (samples.some(sample => !sample.ok)) process.exitCode = 2;
}

async function main(): Promise<void> {
  const options = readOptions(process.argv.slice(2));
  const token = getToken();
  await (options.role === "server" ? serve(options, token) : runClient(options, token));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
