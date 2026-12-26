import { parentPort } from "node:worker_threads";
import { compressImageBufferInProcessAsync, type ImageCompressOptions } from "./imageCompress.js";

interface WorkerMessage {
  id: number;
  buffer: Uint8Array;
  mimeType: string;
  options?: ImageCompressOptions;
}

parentPort?.on("message", (msg: WorkerMessage) => {
  void (async () => {
    try {
      const buf = Buffer.from(msg.buffer.buffer, msg.buffer.byteOffset, msg.buffer.byteLength);
      const result = await compressImageBufferInProcessAsync(buf, msg.mimeType, msg.options);
      parentPort?.postMessage({ id: msg.id, result });
    } catch (error) {
      parentPort?.postMessage({
        id: msg.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});
