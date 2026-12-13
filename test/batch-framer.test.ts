import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchFramer, createBatchFramer } from "../src/core/batch-framer";

describe("BatchFramer", () => {
  let framer: BatchFramer;

  beforeEach(() => {
    framer = new BatchFramer();
  });

  afterEach(() => {
    framer.reset();
  });

  describe("encode", () => {
    it("encodes payload with 4-byte length prefix", () => {
      const payload = Buffer.from("hello");
      const encoded = framer.encode(payload);
      expect(encoded.length).toBe(4 + payload.length);
      expect(encoded.readUInt32BE(0)).toBe(payload.length);
      expect(encoded.subarray(4).toString()).toBe("hello");
    });

    it("handles empty payload", () => {
      const payload = Buffer.alloc(0);
      const encoded = framer.encode(payload);
      expect(encoded.length).toBe(4);
      expect(encoded.readUInt32BE(0)).toBe(0);
    });
  });

  describe("push (decode)", () => {
    it("emits message event for complete frame", () => {
      const payload = Buffer.from("world");
      const onMessage = vi.fn();
      framer.on("message", onMessage);

      const encoded = framer.encode(payload);
      framer.push(encoded);

      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledWith(payload);
    });

    it("handles multiple frames in one chunk", () => {
      const payload1 = Buffer.from("foo");
      const payload2 = Buffer.from("bar");
      const onMessage = vi.fn();
      framer.on("message", onMessage);

      const combined = Buffer.concat([
        framer.encode(payload1),
        framer.encode(payload2),
      ]);
      framer.push(combined);

      expect(onMessage).toHaveBeenCalledTimes(2);
      expect(onMessage.mock.calls[0][0]).toEqual(payload1);
      expect(onMessage.mock.calls[1][0]).toEqual(payload2);
    });

    it("handles partial frames across multiple pushes", () => {
      const payload = Buffer.from("partial test");
      const encoded = framer.encode(payload);
      const onMessage = vi.fn();
      framer.on("message", onMessage);

      // Push in chunks
      framer.push(encoded.subarray(0, 2)); // partial header
      expect(onMessage).not.toHaveBeenCalled();

      framer.push(encoded.subarray(2, 6)); // rest of header + partial payload
      expect(onMessage).not.toHaveBeenCalled();

      framer.push(encoded.subarray(6)); // rest of payload
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledWith(payload);
    });

    it("emits error for oversized frames", () => {
      const smallFramer = new BatchFramer({ maxFrameLength: 10 });
      const payload = Buffer.alloc(20); // Too large
      const onError = vi.fn();
      smallFramer.on("error", onError);

      const encoded = smallFramer.encode(payload);
      smallFramer.push(encoded);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0].message).toMatch(/exceeds limit/);
    });
  });

  describe("batch operations", () => {
    it.each([true, false])(
      "delivers all frames in order with enableWritev=%s",
      async enableWritev => {
        const sender = new BatchFramer({
          enableWritev,
          batchSize: 16,
          flushIntervalMs: 0,
        });
        const receiver = new BatchFramer();
        const messages: string[] = [];
        receiver.on("message", message => messages.push(message.toString()));
        const socket = Object.assign(new EventEmitter(), {
          destroyed: false,
          cork() {},
          uncork() {},
          write(frame: Buffer) {
            receiver.push(frame);
            return true;
          },
          writev(frames: Array<{ chunk: Buffer }>) {
            for (const { chunk } of frames) receiver.push(chunk);
            return true;
          },
        });
        sender.attachSocket(socket as unknown as net.Socket);
        for (const message of ["one", "two", "three"])
          sender.encodeToBatch(Buffer.from(message));
        await sender.flushBatch();
        expect(messages).toEqual(["one", "two", "three"]);
        sender.detachSocket();
        receiver.reset();
      },
    );

    it("queues frames for batching", () => {
      const payload = Buffer.from("batch me");
      framer.encodeToBatch(payload);
      expect(framer.pendingBatchSize).toBe(1);
      expect(framer.pendingBatchBytes).toBe(4 + payload.length);
    });

    it("accumulates multiple frames in batch", () => {
      framer.encodeToBatch(Buffer.from("one"));
      framer.encodeToBatch(Buffer.from("two"));
      framer.encodeToBatch(Buffer.from("three"));

      expect(framer.pendingBatchSize).toBe(3);
    });
  });

  describe("reset", () => {
    it("clears all buffers and state", () => {
      framer.encodeToBatch(Buffer.from("test"));
      framer.push(Buffer.from([0, 0, 0, 5, 104])); // partial frame

      framer.reset();

      expect(framer.pendingBatchSize).toBe(0);
      expect(framer.pendingBatchBytes).toBe(0);
    });
  });

  describe("createBatchFramer helper", () => {
    it("creates framer with custom batch size", () => {
      const customFramer = createBatchFramer(32);
      // Verify it's a valid BatchFramer
      expect(customFramer).toBeInstanceOf(BatchFramer);
    });

    it("creates framer with default batch size", () => {
      const defaultFramer = createBatchFramer();
      expect(defaultFramer).toBeInstanceOf(BatchFramer);
    });
  });

  describe("options", () => {
    it("respects maxFrameLength option", () => {
      const customFramer = new BatchFramer({ maxFrameLength: 100 });
      const onError = vi.fn();
      customFramer.on("error", onError);

      // Create a frame that exceeds the limit
      const header = Buffer.alloc(4);
      header.writeUInt32BE(200, 0);
      customFramer.push(header);

      expect(onError).toHaveBeenCalled();
    });

    it("respects batchSize option for auto-flush", async () => {
      const smallBatchFramer = new BatchFramer({
        batchSize: 2,
        flushIntervalMs: 0, // disable timer flush
      });

      const mockSocket = {
        write: vi.fn(() => true),
        cork: vi.fn(),
        uncork: vi.fn(),
        destroyed: false,
        on: vi.fn(),
      } as unknown as net.Socket;

      smallBatchFramer.attachSocket(mockSocket);

      // Use flush event for deterministic synchronization
      const flushPromise = new Promise<void>(resolve => {
        smallBatchFramer.once("flush", () => resolve());
      });

      // Add frames - should not flush yet
      smallBatchFramer.encodeToBatch(Buffer.from("one"));
      expect(smallBatchFramer.pendingBatchSize).toBe(1);

      // Adding second frame should trigger flush at batchSize=2
      smallBatchFramer.encodeToBatch(Buffer.from("two"));

      // Wait for the flush event instead of arbitrary timeout
      await flushPromise;

      expect(mockSocket.write).toHaveBeenCalled();
    });
  });
});

describe("mid-flush pressure", () => {
  function blockedOnce(blocks = 1, enableWritev = true) {
    const framer = new BatchFramer({
      batchSize: 16,
      flushIntervalMs: 0,
      enableWritev,
    });
    const written: number[] = [];
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableLength: 5,
      cork() {},
      uncork() {},
      write(frame: Buffer) {
        written.push(frame[4]);
        return written.length > blocks;
      },
    });
    framer.attachSocket(socket as unknown as net.Socket);
    for (const n of [1, 2, 3]) framer.encodeToBatch(Buffer.from([n]));
    return { framer, socket, written };
  }

  it("preserves non-vector order across backpressure and newer frames", async () => {
    const { framer, socket, written } = blockedOnce(1, false);
    const pending = framer.flushBatch();
    framer.encodeToBatch(Buffer.from([4]));
    expect(written).toEqual([1]);
    socket.emit("drain");
    await pending;
    await framer.flushBatch();
    expect(written).toEqual([1, 2, 3, 4]);
    framer.detachSocket();
  });

  it("applies cap changes to the next batch without overtaking queued frames", async () => {
    const { framer, socket, written } = blockedOnce();
    framer.on("flush", () => framer.setFlushCaps(2));
    const pending = framer.flushBatch();
    framer.encodeToBatch(Buffer.from([4]));
    socket.emit("drain");
    await pending;
    await framer.flushBatch();
    expect(written).toEqual([1, 2, 3, 4]);
    framer.detachSocket();
  });

  it("keeps a second blocked write paused until its own drain", async () => {
    const { framer, socket, written } = blockedOnce(2);
    const first = framer.flushBatch();
    socket.emit("drain");
    await first;
    const pending = framer.flushBatch();
    expect(written).toEqual([1, 2]);
    socket.emit("drain");
    await pending;
    expect(written).toEqual([1, 2, 3]);
    expect(framer.getStats().backpressureEvents).toBe(2);
    framer.detachSocket();
  });

  it("retains pressure reporting for partial custom writes", async () => {
    const framer = new BatchFramer({ flushIntervalMs: 0 });
    const pressure = vi.fn();
    framer.on("backpressure", pressure);
    framer.setFlushHandler(() => 5);
    framer.encodeToBatch(Buffer.from([1]));
    framer.encodeToBatch(Buffer.from([2]));
    await framer.flushBatch();
    expect(pressure).toHaveBeenCalledWith({ queuedBytes: 5 });
    expect(framer.getStats().requeuedBytes).toBe(5);
    await framer.flushBatch();
    expect(framer.pendingBatchBytes).toBe(0);
    framer.reset();
  });

  it("signals a blocked write once even when it requeues a remainder", async () => {
    const { framer, socket, written } = blockedOnce();
    const pressure = vi.fn();
    framer.on("backpressure", pressure);
    const pending = framer.flushBatch();
    socket.emit("drain");
    await pending;
    expect(written).toEqual([1, 2, 3]);
    expect(pressure).toHaveBeenCalledTimes(1);
    expect(framer.getStats().backpressureEvents).toBe(1);
    framer.detachSocket();
  });
});

describe("socket byte budget", () => {
  function fixture(enabled = true) {
    const framer = new BatchFramer({
      socketByteBudget: enabled,
      batchSize: 64,
      flushIntervalMs: 0,
    });
    const socket = Object.assign(new EventEmitter(), {
      writableHighWaterMark: 100,
      writableLength: 40,
      destroyed: false,
      cork() {},
      uncork() {},
      write: vi.fn(() => true),
    });
    framer.attachSocket(socket as unknown as net.Socket);
    return { socket, framer };
  }

  it("accounts for headers and outstanding writes without splitting frames", async () => {
    const { framer } = fixture();
    const sizes: number[] = [];
    framer.on("flush", e => sizes.push(e.totalBytes));
    for (const n of [24, 32, 160]) framer.encodeToBatch(Buffer.alloc(n));
    expect(framer.getFlushPreview()).toEqual({
      bufferCount: 2,
      totalBytes: 64,
    });
    await framer.flushBatch();
    await framer.flushBatch();
    expect(sizes).toEqual([64, 164]);
    framer.detachSocket();
  });

  it("keeps configured caps and respects opt-out", () => {
    for (const enabled of [true, false]) {
      const { framer } = fixture(enabled);
      for (let i = 0; i < 5; i++) framer.encodeToBatch(Buffer.alloc(21));
      expect(framer.getFlushPreview().bufferCount).toBe(enabled ? 3 : 5);
      framer.setFlushCaps(4, 50);
      expect(framer.getFlushPreview().bufferCount).toBe(2);
      framer.detachSocket();
    }
  });

  it.each([1, 10])(
    "restores the full target after a %i ms drain",
    async delay => {
      const { framer, socket } = fixture();
      const now = vi.spyOn(performance, "now").mockReturnValue(10);
      try {
        socket.writableLength = 0;
        socket.write.mockReturnValueOnce(false);
        framer.encodeToBatch(Buffer.alloc(96));
        const blocked = framer.flushBatch();
        now.mockReturnValue(10 + delay);
        socket.emit("drain");
        await blocked;
        for (let i = 0; i < 36; i++) framer.encodeToBatch(Buffer.alloc(21));
        for (let i = 0; i < 8; i++) {
          expect(framer.getFlushPreview().bufferCount).toBe(delay >= 8 ? 2 : 4);
          await framer.flushBatch();
        }
        expect(framer.getFlushPreview().bufferCount).toBe(4);
      } finally {
        now.mockRestore();
        framer.detachSocket();
      }
    },
  );
});
