import { createHash, randomUUID } from "crypto";
import net from "net";
import type {
  Deserializer,
  FramingMode,
  Payload,
  QWTlsOptions,
  QWormholeServerConnection,
  QWormholeServerEvents,
  QWormholeServerOptions,
  QWormholeTelemetry,
  SendOptions,
  Serializer,
} from "src/types/types";
import tls from "tls";
import {
  attachCoherenceAdapter,
  type CoherenceAdapterHandle,
  type CoherenceAdapterOptions,
} from "../coherence/adapter";
import { BatchFramer } from "../core/batch-framer";
import { bufferDeserializer, defaultSerializer } from "../core/codecs";
import {
  createFlowController,
  type FlowController,
} from "../core/flow-controller";
import { LengthPrefixedFramer } from "../core/framing";
import { PriorityQueue, TokenBucket, delay } from "../core/qos";
import type { EntropyMetrics } from "../handshake/entropy-policy";
import {
  computeEntropyMetrics,
  deriveEntropyPolicy,
} from "../handshake/entropy-policy";
import { type HandshakePayload } from "../handshake/handshake-policy";
import {
  isNegentropicHandshake,
  verifyNegentropicHandshake,
} from "../handshake/negentropic-handshake";
import { handshakePayloadSchema } from "../schema/scp";
import { applyQWormholeServerSecurityDefaults } from "../security/env";
import { QWormholeError } from "../utils/errors";
import { inferMessageType } from "../utils/negentropic-diagnostics";
import { TypedEventEmitter } from "../utils/typedEmitter";

const randomId = () =>
  typeof randomUUID === "function"
    ? randomUUID()
    : Math.random().toString(36).slice(2);

type ManagedConnection = QWormholeServerConnection & {
  queue: PriorityQueue<Buffer>;
  limiter?: TokenBucket;
  draining: boolean;
  handshakePending: boolean;
  flushInFlight?: Promise<void>;
  outboundFramer?: BatchFramer;
  flowController?: FlowController;
  coherenceAdapter?: CoherenceAdapterHandle;
  entropyMetrics: EntropyMetrics;
  peerIsNative: boolean;
  handshakeMessageDelivered: boolean;
  tuneFramer?: () => void;
};

const DRAIN_BATCH_SIZE = 64;

type TrustSnapshotReason = "close" | "error" | "disconnect";

type InternalServerOptions<TMessage> = Omit<
  QWormholeServerOptions<TMessage>,
  "onAuthorizeConnection"
> & {
  serializer: Serializer;
  deserializer: Deserializer<TMessage>;
  framing: FramingMode;
  onAuthorizeConnection?: QWormholeServerOptions<TMessage>["onAuthorizeConnection"];
  rateLimitBytesPerSec?: number;
  rateLimitBurstBytes?: number;
  verifyHandshake?: (payload: unknown) => boolean | Promise<boolean>;
  tls?: QWTlsOptions;
  emitHandshakeMessages?: boolean;
  coherence?: CoherenceAdapterOptions;
  disableFlowController?: boolean;
  flowFastPath?: boolean;
};

// const resolveFramerCaps = (sliceSize: number, peerIsNative: boolean) => {
//   const minBuffers = 8;
//   const maxBuffers = peerIsNative ? 96 : 48;
//   const buffers = Math.min(maxBuffers, Math.max(minBuffers, sliceSize * 2));
//   const maxBytes = peerIsNative ? 128 * 1024 : 64 * 1024;
//   const flushMs = peerIsNative ? 1 : 2;
//   return { maxBuffers: buffers, maxBytes, flushMs };
// };

export class QWormholeServer<TMessage = Buffer> extends TypedEventEmitter<
  QWormholeServerEvents<TMessage>
> {
  // Track failed handshakes with timestamp for TTL-based cleanup
  private failedHandshakes = new Map<
    string,
    { count: number; lastFailed: number }
  >();
  private failedHandshakesTTLMs = 60 * 60 * 1000; // 1 hour TTL
  private failedHandshakesMaxSize = 10000; // Maximum entries to prevent unbounded growth
  private readonly server: net.Server | tls.Server;
  private readonly clients = new Map<string, ManagedConnection>();
  private readonly options: InternalServerOptions<TMessage>;
  private readonly encoder = new LengthPrefixedFramer();
  private telemetry: QWormholeTelemetry = {
    bytesIn: 0,
    bytesOut: 0,
    connections: 0,
    backpressureEvents: 0,
    drainEvents: 0,
  };
  private telemetryPublishScheduled = false;

  constructor(options: QWormholeServerOptions<TMessage>) {
    super();
    this.options = this.buildOptions(options);
    if (this.options.tls?.enabled) {
      this.server = tls.createServer(
        {
          key: this.options.tls.key,
          cert: this.options.tls.cert,
          ca: this.options.tls.ca,
          requestCert: this.options.tls.requestCert,
          rejectUnauthorized:
            this.options.tls.rejectUnauthorized ??
            Boolean(this.options.tls.requestCert),
          ALPNProtocols: this.options.tls.alpnProtocols,
          passphrase: this.options.tls.passphrase,
        },
        socket => {
          void this.handleConnection(socket);
        },
      );
    } else {
      this.server = net.createServer(
        { allowHalfOpen: this.options.allowHalfOpen },
        socket => {
          void this.handleConnection(socket);
        },
      );
    }
    this.server.on("error", err => this.emit("error", err));
    this.on("error", err => {
      console.error("[QWormholeServer] error:", err);
    });
  }

  async listen(): Promise<net.AddressInfo> {
    return new Promise((resolve, reject) => {
      this.server.listen(
        {
          host: this.options.host,
          port: this.options.port,
          reusePort: this.options.reusePort,
        },
        () => {
          const address = this.server.address();
          if (!address || typeof address === "string") {
            reject(
              new Error(
                "QWormholeServer could not determine listening address",
              ),
            );
            return;
          }
          this.emit("listening", address);
          resolve(address);
        },
      );

      this.server.once("error", reject);
    });
  }

  async close(_gracefulMs = 250): Promise<void> {
    const clients = Array.from(this.clients.values());

    for (const connection of clients) {
      try {
        connection.end();
      } catch (err) {
        this.emit("error", err as Error);
      }
    }

    for (const connection of clients) {
      try {
        connection.destroy();
      } catch (err) {
        this.emit("error", err as Error);
      }
    }

    this.clients.clear();

    await new Promise<void>((resolve, reject) => {
      const onClose = () => {
        cleanup();
        this.emit("close", undefined as never);
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        (this.server as any).removeListener("close", onClose);
        (this.server as any).removeListener("error", onError);
      };
      this.server.once("close", onClose);
      this.server.once("error", onError);
      this.server.close();
    });
  }

  broadcast(payload: Payload): void {
    for (const client of this.clients.values()) {
      void client.send(payload);
    }
  }

  async shutdown(gracefulMs = 1000): Promise<void> {
    await this.close(gracefulMs);
  }

  getConnection(id: string): QWormholeServerConnection | undefined {
    return this.clients.get(id);
  }

  getConnectionCount(): number {
    return this.clients.size;
  }

  /**
   * Record a failed handshake attempt with TTL-based cleanup
   */
  private recordFailedHandshake(key: string): void {
    const now = Date.now();

    // Prune expired entries if map is getting large
    if (this.failedHandshakes.size >= this.failedHandshakesMaxSize) {
      this.pruneExpiredHandshakeFailures();
    }

    // Still too large after pruning? Remove oldest entries
    if (this.failedHandshakes.size >= this.failedHandshakesMaxSize) {
      const sortedEntries = Array.from(this.failedHandshakes.entries()).sort(
        (a, b) => a[1].lastFailed - b[1].lastFailed,
      );
      // Remove oldest 10%
      const toRemove = Math.ceil(sortedEntries.length * 0.1);
      for (let i = 0; i < toRemove; i++) {
        this.failedHandshakes.delete(sortedEntries[i][0]);
      }
    }

    const existing = this.failedHandshakes.get(key);
    if (existing) {
      this.failedHandshakes.set(key, {
        count: existing.count + 1,
        lastFailed: now,
      });
    } else {
      this.failedHandshakes.set(key, { count: 1, lastFailed: now });
    }
  }

  /**
   * Prune expired handshake failure entries
   */
  private pruneExpiredHandshakeFailures(): void {
    const now = Date.now();
    for (const [key, entry] of this.failedHandshakes.entries()) {
      if (now - entry.lastFailed > this.failedHandshakesTTLMs) {
        this.failedHandshakes.delete(key);
      }
    }
  }

  private async handleConnection(socket: net.Socket): Promise<void> {
    // Socket hygiene: disable Nagle and align writable highWaterMark for batching.
    try {
      socket.setNoDelay(true);
      const writableState = (socket as any)._writableState;
      if (writableState && writableState.highWaterMark < 96 * 1024) {
        writableState.highWaterMark = 96 * 1024;
      }
    } catch {
      // best-effort
    }

    if (
      this.options.maxClients &&
      this.clients.size >= this.options.maxClients
    ) {
      socket.destroy();
      this.emit(
        "error",
        new QWormholeError("E_MAX_CLIENTS", "Max clients reached"),
      );
      return;
    }

    if (this.options.allowConnection) {
      const allow = await this.options.allowConnection(
        socket.remoteAddress ?? undefined,
      );
      if (!allow) {
        socket.destroy();
        return;
      }
    }

    if (this.options.onAuthorizeConnection) {
      const allow = await this.options.onAuthorizeConnection(socket);
      if (!allow) {
        socket.destroy();
        return;
      }
    }

    const connection = this.createConnection(socket);
    const decoder =
      this.options.framing === "length-prefixed"
        ? new LengthPrefixedFramer({
            maxFrameLength: this.options.maxFrameLength,
          })
        : undefined;

    if (this.options.keepAlive) {
      socket.setKeepAlive(true, this.options.keepAliveDelayMs);
    }
    if (this.options.idleTimeoutMs) {
      socket.setTimeout(this.options.idleTimeoutMs);
    }

    if (decoder) {
      decoder.on("message", data => {
        const payload = this.options.deserializer(data);
        const handledHandshake =
          connection.handshakePending && this.handleHandshake(connection, data);
        if (handledHandshake) {
          if (this.options.emitHandshakeMessages) {
            connection.handshakeMessageDelivered = true;
            this.emit("message", { client: connection, data: payload });
          }
          return;
        }
        if (
          this.options.emitHandshakeMessages &&
          connection.handshakeMessageDelivered &&
          this.isHandshakePayload(payload)
        ) {
          return;
        }
        this.emit("message", { client: connection, data: payload });
      });
      decoder.on("error", err => this.emit("error", err));
    }

    this.clients.set(connection.id, connection);
    this.telemetry.connections = this.clients.size;
    this.publishTelemetry();
    this.emit("connection", connection);

    socket.on("data", chunk => {
      this.telemetry.bytesIn += chunk.length;
      if (decoder) {
        decoder.push(chunk);
      } else {
        const payload = this.options.deserializer(chunk);
        const handledHandshake =
          connection.handshakePending &&
          this.handleHandshake(connection, chunk);
        if (handledHandshake) {
          if (this.options.emitHandshakeMessages) {
            connection.handshakeMessageDelivered = true;
            this.emit("message", { client: connection, data: payload });
          }
          return;
        }
        if (
          this.options.emitHandshakeMessages &&
          connection.handshakeMessageDelivered &&
          this.isHandshakePayload(payload)
        ) {
          return;
        }
        this.emit("message", { client: connection, data: payload });
      }
      this.publishTelemetry();
    });

    socket.on("close", hadError => {
      this.publishTrustSnapshot(connection, hadError ? "error" : "close");
      connection.coherenceAdapter?.stop();
      connection.coherenceAdapter = undefined;
      connection.outboundFramer?.detachSocket();
      connection.outboundFramer = undefined;
      connection.flowController = undefined;
      this.clients.delete(connection.id);
      this.telemetry.connections = this.clients.size;
      this.publishTelemetry();
      this.emit("clientClosed", { client: connection, hadError });
    });

    socket.on("timeout", () => socket.end());
    socket.on("error", err => {
      // Prevent uncaught exceptions during handshake rejection
      this.emit("error", err);
    });
  }

  private shouldEnableCoherence(): boolean {
    if (this.options.coherence?.enabled !== undefined) {
      return this.options.coherence.enabled;
    }
    return process.env.QWORMHOLE_COHERENCE === "1";
  }

  private attachCoherenceAdapter(connection: ManagedConnection): void {
    connection.coherenceAdapter?.stop();
    connection.coherenceAdapter = undefined;
    if (!this.shouldEnableCoherence()) return;
    if (connection.peerIsNative) return;
    if (!connection.outboundFramer || !connection.flowController) return;
    connection.coherenceAdapter = attachCoherenceAdapter(
      connection.outboundFramer,
      connection.flowController,
      this.options.coherence,
    );
  }

  private createConnection(socket: net.Socket): ManagedConnection {
    const id = randomId();
    const entropyMetrics = computeEntropyMetrics(0.5);
    const disableFlow = this.options.disableFlowController === true;
    const outboundFramer =
      this.options.framing === "length-prefixed"
        ? new BatchFramer({ socketByteBudget: this.options.socketByteBudget })
        : undefined;
    outboundFramer?.attachSocket(socket);
    const flowController = outboundFramer
      ? disableFlow
        ? undefined
        : createFlowController(entropyMetrics, {
            fastPath: this.options.flowFastPath,
          })
      : undefined;
    let connection: ManagedConnection;
    const tuneFramer = () => {
      if (!outboundFramer || !flowController) return;
      const batchSize = flowController.resolveBatchSize(
        connection?.peerIsNative ?? false,
      );
      const caps = flowController.resolveFramerCaps(
        connection?.peerIsNative ?? false,
      );
      outboundFramer.setBatchTiming(batchSize, caps.flushMs);
      outboundFramer.setFlushCaps(caps.maxBuffers, caps.maxBytes);
    };
    connection = {
      id,
      socket,
      remoteAddress: socket.remoteAddress ?? undefined,
      remotePort: socket.remotePort ?? undefined,
      send: (payload: Payload, options?: SendOptions) =>
        this.write(connection, payload, options).catch(err => {
          this.emit("error", err);
          throw err;
        }),
      end: () => socket.end(),
      destroy: () => socket.destroy(),
      backpressured: false,
      draining: false,
      queue: new PriorityQueue<Buffer>(),
      flushInFlight: undefined,
      limiter: this.options.rateLimitBytesPerSec
        ? new TokenBucket(
            this.options.rateLimitBytesPerSec,
            this.options.rateLimitBurstBytes ??
              this.options.rateLimitBytesPerSec,
          )
        : undefined,
      handshakePending: Boolean(this.options.protocolVersion),
      outboundFramer,
      flowController,
      entropyMetrics,
      peerIsNative: false,
      handshakeMessageDelivered: false,
      tuneFramer,
    };

    if (outboundFramer) {
      outboundFramer.on("backpressure", ({ queuedBytes }) => {
        connection.flowController?.onBackpressure(queuedBytes);
        tuneFramer();
        this.telemetry.backpressureEvents += 1;
        this.publishTelemetry();
        this.emit("backpressure", {
          client: connection,
          queuedBytes,
          threshold:
            this.options.maxBackpressureBytes ?? Number.POSITIVE_INFINITY,
        });
      });
      outboundFramer.on("drain", () => {
        connection.flowController?.onDrain();
        tuneFramer();
        this.telemetry.drainEvents += 1;
        this.publishTelemetry();
        this.emit("drain", { client: connection });
      });
      outboundFramer.on("flush", ({ bufferCount, totalBytes }) => {
        flowController?.handleFlushMetrics(bufferCount, totalBytes);
        tuneFramer();
      });
      flowController?.on("sliceDrift", tuneFramer);
      tuneFramer();
    }
    this.attachCoherenceAdapter(connection);
    return connection;
  }

  private async write(
    connection: ManagedConnection,
    payload: Payload,
    options?: SendOptions,
  ): Promise<void> {
    connection.flowController?.recordMessageType(inferMessageType(payload));
    const serialized = this.options.serializer(payload);
    const priority = options?.priority ?? 0;
    connection.queue.enqueue(serialized, priority);

    if (connection.draining) {
      if (connection.flushInFlight) {
        await connection.flushInFlight;
      }
      return;
    }

    connection.draining = true;
    connection.flushInFlight = this.drainConnectionQueue(connection).finally(() => {
      connection.draining = false;
      connection.flushInFlight = undefined;
      if (connection.queue.length > 0 && !connection.socket.destroyed) {
        connection.draining = true;
        connection.flushInFlight = this.drainConnectionQueue(connection).finally(
          () => {
            connection.draining = false;
            connection.flushInFlight = undefined;
          },
        );
      }
    });

    await connection.flushInFlight;
  }

  private async drainConnectionQueue(
    connection: ManagedConnection,
  ): Promise<void> {
    const usingFlowController = Boolean(
      connection.outboundFramer && connection.flowController,
    );

    if (connection.backpressured && !usingFlowController) return;

    while (connection.queue.length > 0) {
      const batch = connection.queue.dequeueMany(DRAIN_BATCH_SIZE);
      if (batch.length === 0) break;
      for (const next of batch) {
        const estimatedBytes =
          this.options.framing === "length-prefixed"
            ? next.length + 4
            : next.length;

        if (connection.limiter) {
          const wait = connection.limiter.reserve(estimatedBytes);
          if (wait > 0) {
            await delay(wait);
          }
        }

        if (
          usingFlowController &&
          connection.outboundFramer &&
          connection.flowController
        ) {
          const projectedBuffer =
            connection.socket.writableLength + estimatedBytes;
          if (
            this.options.maxBackpressureBytes &&
            projectedBuffer > this.options.maxBackpressureBytes
          ) {
            const err = new QWormholeError(
              "E_BACKPRESSURE",
              "Backpressure limit exceeded",
            );
            connection.socket.destroy(err);
            throw err;
          }
          const pending = connection.flowController.enqueue(
            next,
            connection.outboundFramer,
          );
          if (pending) {
            try {
              await pending;
            } catch (err) {
              this.emit(
                "error",
                err instanceof Error ? err : new Error(String(err)),
              );
            }
          }
          continue;
        }
        if (connection.outboundFramer) {
          connection.outboundFramer.encodeToBatch(next);
          continue;
        }

        const framed =
          this.options.framing === "length-prefixed"
            ? this.encoder.encode(next)
            : next;

        const projectedBuffer = connection.socket.writableLength + framed.length;
        if (
          this.options.maxBackpressureBytes &&
          projectedBuffer > this.options.maxBackpressureBytes
        ) {
          const err = new QWormholeError(
            "E_BACKPRESSURE",
            "Backpressure limit exceeded",
          );
          connection.socket.destroy(err);
          throw err;
        }

        const canWrite = connection.socket.write(framed);
        this.telemetry.bytesOut += framed.length;
        this.publishTelemetry();
        if (canWrite) {
          if (connection.backpressured) {
            connection.backpressured = false;
            this.emit("drain", { client: connection });
            this.telemetry.drainEvents += 1;
            this.publishTelemetry();
          }
          continue;
        }

        connection.backpressured = true;
        this.telemetry.backpressureEvents += 1;
        this.publishTelemetry();
        this.emit("backpressure", {
          client: connection,
          queuedBytes: connection.socket.writableLength,
          threshold:
            this.options.maxBackpressureBytes ?? Number.POSITIVE_INFINITY,
        });

        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            connection.socket.off("error", onError);
            connection.backpressured = false;
            this.emit("drain", { client: connection });
            this.telemetry.drainEvents += 1;
            this.publishTelemetry();
            resolve();
          };
          const onError = (err: Error) => {
            connection.socket.off("drain", onDrain);
            reject(err);
          };
          connection.socket.once("drain", onDrain);
          connection.socket.once("error", onError);
        });
      }
    }

    if (
      usingFlowController &&
      connection.outboundFramer &&
      connection.flowController
    ) {
      await connection.flowController.flushPending(connection.outboundFramer);
    }
  }

  private buildOptions(
    options: QWormholeServerOptions<TMessage>,
  ): InternalServerOptions<TMessage> {
    const secured = applyQWormholeServerSecurityDefaults(options);
    const deserializer = (secured.deserializer ??
      bufferDeserializer) as Deserializer<TMessage>;

    return {
      host: secured.host,
      port: secured.port,
      localAddress: secured.localAddress ?? undefined,
      localPort: secured.localPort ?? undefined,
      interfaceName: secured.interfaceName ?? undefined,
      connectTimeoutMs: secured.connectTimeoutMs ?? undefined,
      protocolVersion: secured.protocolVersion ?? undefined,
      handshakeTags: secured.handshakeTags ?? undefined,
      allowHalfOpen: secured.allowHalfOpen ?? false,
      framing: secured.framing ?? "length-prefixed",
      maxFrameLength: secured.maxFrameLength ?? undefined,
      keepAlive: secured.keepAlive ?? true,
      keepAliveDelayMs: secured.keepAliveDelayMs ?? 30_000,
      idleTimeoutMs: secured.idleTimeoutMs ?? 0,
      maxBackpressureBytes: secured.maxBackpressureBytes ?? 5 * 1024 * 1024,
      rateLimitBytesPerSec: secured.rateLimitBytesPerSec ?? undefined,
      rateLimitBurstBytes:
        secured.rateLimitBurstBytes ?? secured.rateLimitBytesPerSec,
      maxClients: secured.maxClients ?? undefined,
      onTelemetry: secured.onTelemetry,
      allowConnection: secured.allowConnection,
      serializer: secured.serializer ?? defaultSerializer,
      deserializer,
      emitHandshakeMessages: secured.emitHandshakeMessages ?? false,
      reconnect: secured.reconnect ?? {
        enabled: false,
        initialDelayMs: 0,
        maxDelayMs: 0,
        multiplier: 0,
        maxAttempts: 0,
      },
      onAuthorizeConnection: secured.onAuthorizeConnection,
      verifyHandshake: secured.verifyHandshake,
      tls: secured.tls,
      coherence: secured.coherence ?? undefined,
      disableFlowController: secured.disableFlowController ?? false,
      flowFastPath: secured.flowFastPath ?? false,
      socketByteBudget: secured.socketByteBudget ?? false,
    };
  }

  private handleHandshake(
    connection: ManagedConnection,
    data: Buffer,
  ): boolean {
    let verified = false;
    try {
      const parsedPayload = JSON.parse(data.toString("utf8"));
      const parsedResult = handshakePayloadSchema.safeParse(parsedPayload);
      if (!parsedResult.success) {
        this.emit(
          "error",
          new QWormholeError(
            "E_INVALID_HANDSHAKE_PAYLOAD",
            "Invalid handshake payload",
          ),
        );
        this.clients.delete(connection.id);
        connection.socket.destroy(new Error("Invalid handshake payload"));
        this.emit("clientClosed", { client: connection, hadError: true });
        this.telemetry.connections = this.clients.size;
        this.publishTelemetry();
        connection.handshakePending = false;
        return true;
      }
      const parsed: HandshakePayload = parsedResult.data;
      if (
        this.options.protocolVersion &&
        parsed.version &&
        parsed.version !== this.options.protocolVersion
      ) {
        this.clients.delete(connection.id);
        connection.socket.destroy(new Error("Protocol version mismatch"));
        this.emit("clientClosed", { client: connection, hadError: true });
        this.telemetry.connections = this.clients.size;
        this.publishTelemetry();
        connection.handshakePending = false;
        return true;
      }
      if (!this.verifyTlsFingerprint(connection.socket, parsed.tags)) {
        this.clients.delete(connection.id);
        connection.socket.destroy(new Error("TLS fingerprint mismatch"));
        this.emit("clientClosed", { client: connection, hadError: true });
        this.telemetry.connections = this.clients.size;
        this.publishTelemetry();
        connection.handshakePending = false;
        return false;
      }
      const verify = this.options.verifyHandshake;
      if (verify) {
        const result = verify(parsed);
        if (result instanceof Promise) {
          result
            .then(ok => {
              if (!ok) {
                this.clients.delete(connection.id);
                connection.socket.destroy(new Error("Handshake rejected"));
                this.emit("clientClosed", {
                  client: connection,
                  hadError: true,
                });
                this.telemetry.connections = this.clients.size;
                this.publishTelemetry();
                connection.handshakePending = false;
                return false;
              }
              this.attachHandshake(connection, parsed);
            })
            .catch(err => {
              this.clients.delete(connection.id);
              connection.socket.destroy(
                err instanceof Error ? err : new Error(String(err)),
              );
              this.emit("clientClosed", { client: connection, hadError: true });
              this.telemetry.connections = this.clients.size;
              this.publishTelemetry();
              connection.handshakePending = false;
              return false;
            });
          return false;
        }
        if (!result) {
          const key = connection.remoteAddress ?? connection.id;
          this.recordFailedHandshake(key);
          this.clients.delete(connection.id);
          connection.socket.destroy(new Error("Handshake rejected"));
          this.emit("clientClosed", { client: connection, hadError: true });
          this.telemetry.connections = this.clients.size;
          this.publishTelemetry();
          connection.handshakePending = false;
          return false;
        }
      } else if (
        isNegentropicHandshake(parsed) &&
        !verifyNegentropicHandshake(parsed)
      ) {
        this.clients.delete(connection.id);
        this.emit(
          "error",
          new QWormholeError(
            "E_INVALID_HANDSHAKE_SIGNATURE",
            "Invalid negentropic handshake signature",
          ),
        );
        connection.socket.destroy(
          new Error("Invalid negentropic handshake signature"),
        );
        this.emit("clientClosed", { client: connection, hadError: true });
        this.telemetry.connections = this.clients.size;
        this.publishTelemetry();
        connection.handshakePending = false;
        return false;
      }
      this.attachHandshake(connection, parsed);
      verified = true;
      return verified;
    } catch {
      this.clients.delete(connection.id);
      this.emit(
        "error",
        new QWormholeError(
          "E_INVALID_HANDSHAKE_SIGNATURE",
          "Invalid negentropic handshake signature",
        ),
      );
      connection.socket.destroy(); // Prevent uncaught exception
      this.emit("clientClosed", { client: connection, hadError: true });
      this.telemetry.connections = this.clients.size;
      this.publishTelemetry();
      connection.handshakePending = false;
      return false;
    }
  }

  private attachHandshake(
    connection: ManagedConnection,
    parsed: HandshakePayload,
  ): void {
    const tlsInfo = this.collectTlsInfo(connection.socket, parsed.negHash);

    // Derive entropy policy from handshake (0.3.2)
    const nIndex = parsed.nIndex ?? parsed.entropyMetrics?.negIndex ?? 0.5;
    const entropyMetrics =
      parsed.entropyMetrics ?? computeEntropyMetrics(nIndex);
    const policy = deriveEntropyPolicy(entropyMetrics);
    const peerIsNative = policy.framing === "zero-copy-writev";

    connection.handshake = {
      version: parsed.version,
      tags: parsed.tags,
      nIndex: parsed.nIndex,
      negHash: parsed.negHash,
      entropyMetrics: {
        entropy: entropyMetrics.entropy,
        entropyVelocity: entropyMetrics.entropyVelocity,
        coherence: entropyMetrics.coherence,
        negIndex: entropyMetrics.negIndex,
      },
      policy: {
        mode: policy.mode,
        framing: policy.framing,
        batchSize: policy.batchSize,
        codec: policy.codec,
        requireAck: policy.requireAck,
        requireChecksum: policy.requireChecksum,
        trustLevel: policy.trustLevel,
      },
      tls: tlsInfo,
    };
    connection.entropyMetrics = entropyMetrics;
    connection.peerIsNative = peerIsNative;
    if (connection.outboundFramer) {
      connection.flowController = createFlowController(entropyMetrics, {
        peerIsNative,
      });
      if (connection.tuneFramer) {
        connection.flowController.on("sliceDrift", connection.tuneFramer);
        connection.tuneFramer();
      }
    }
    this.attachCoherenceAdapter(connection);
    connection.handshakePending = false;
  }

  private collectTlsInfo(socket: net.Socket, negHash?: string) {
    if (!(socket instanceof tls.TLSSocket)) return undefined;
    const peer = socket.getPeerCertificate?.(true) as
      | (tls.PeerCertificate & { fingerprint256?: string })
      | null;
    const cipher = socket.getCipher?.();
    const rawProtocol = socket.getProtocol?.();
    const tlsInfo = {
      alpnProtocol:
        socket.alpnProtocol === null ? undefined : socket.alpnProtocol,
      authorized: socket.authorized,
      peerFingerprint256: peer?.fingerprint256,
      peerFingerprint: peer?.fingerprint,
      protocol: rawProtocol === null ? undefined : rawProtocol,
      cipher: cipher?.name,
      tlsSessionKey: this.deriveTlsSessionKey(socket, negHash),
    };
    return tlsInfo;
  }

  private deriveTlsSessionKey(
    socket: tls.TLSSocket,
    negHash?: string,
  ): string | undefined {
    const opts = this.options.tls?.exportKeyingMaterial;
    if (!opts || typeof socket.exportKeyingMaterial !== "function") return;
    const label = opts.label ?? "qwormhole-negentropic";
    const length = opts.length ?? 32;
    const context = opts.context ?? Buffer.alloc(0);
    try {
      const material = socket.exportKeyingMaterial(length, label, context);
      if (negHash) {
        return createHash("sha256")
          .update(material)
          .update(negHash)
          .digest("base64");
      }
      return material.toString("base64");
    } catch {
      return undefined;
    }
  }

  private verifyTlsFingerprint(
    socket: net.Socket,
    tags?: Record<string, unknown>,
  ): boolean {
    if (!(socket instanceof tls.TLSSocket)) return true;
    if (!tags) return true;
    const expected256 =
      typeof (tags as Record<string, unknown>).tlsFingerprint256 === "string"
        ? (tags as Record<string, string>).tlsFingerprint256
        : undefined;
    const expected =
      typeof (tags as Record<string, unknown>).tlsFingerprint === "string"
        ? (tags as Record<string, string>).tlsFingerprint
        : undefined;
    if (!expected256 && !expected) return true;
    const peer = socket.getPeerCertificate?.(true) as
      | (tls.PeerCertificate & { fingerprint256?: string })
      | null;
    if (!peer || Object.keys(peer).length === 0) return false;
    if (expected256 && peer.fingerprint256 !== expected256) return false;
    if (expected && peer.fingerprint !== expected) return false;
    return true;
  }

  private publishTelemetry(): void {
    if (!this.options.onTelemetry) return;
    if (this.telemetryPublishScheduled) return;
    this.telemetryPublishScheduled = true;
    queueMicrotask(() => {
      this.telemetryPublishScheduled = false;
      this.options.onTelemetry?.(this.telemetry);
    });
  }

  private publishTrustSnapshot(
    connection: ManagedConnection,
    reason: TrustSnapshotReason,
  ): void {
    const sink = this.options.onTrustSnapshot;
    if (!sink) return;
    const framer = connection.outboundFramer;
    const controller = connection.flowController;
    if (!framer || !controller) return;
    const handshake = connection.handshake;
    const remoteAddress = connection.remoteAddress;
    const remotePort = connection.remotePort;
    const peerId =
      (handshake?.tags?.origin as string | undefined) ?? connection.id;
    void (async () => {
      try {
        const [flowDiagnostics, batchStats] = await Promise.all([
          controller.snapshot(framer, { reset: true }),
          framer.snapshot({ reset: true }),
        ]);
        const queueStats = connection.queue.snapshot({ reset: true });
        await sink({
          direction: "server",
          reason,
          timestamp: Date.now(),
          remoteAddress,
          remotePort,
          peerId,
          handshakeTags: handshake?.tags,
          entropyMetrics: handshake?.entropyMetrics,
          policyTrustLevel: handshake?.policy?.trustLevel,
          flowDiagnostics,
          batchStats,
          queueStats,
        });
      } catch (err) {
        console.warn("[QWormholeServer] failed to publish trust snapshot", err);
      }
    })();
  }

  private isHandshakePayload(payload: unknown): payload is { type?: string } {
    return (
      !!payload &&
      typeof payload === "object" &&
      (payload as { type?: string }).type === "handshake"
    );
  }
}
