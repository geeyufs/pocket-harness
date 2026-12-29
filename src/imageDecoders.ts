import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as sea from "node:sea";
import * as avifDecodeMod from "@jsquash/avif/decode.js";
import * as jxlDecodeMod from "@jsquash/jxl/decode.js";
import * as webpDecodeMod from "@jsquash/webp/decode.js";
import * as bmp from "bmp-ts";
import * as jpeg from "jpeg-js";
import { GifReader } from "omggif";
import { PNG } from "pngjs";
import UTIF from "utif2";

export interface DecodedRgbaImage {
  data: Uint8Array;
  width: number;
  height: number;
  orientation?: number;
  animated?: boolean;
}

export const IMAGE_HEADER_PEEK_BYTES = 64;

export const PROVIDER_NATIVE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
]);

export const SUPPORTED_SYNC_COMPRESS_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "image/tif",
]);

export const SUPPORTED_ASYNC_COMPRESS_MIMES = new Set([
  "image/webp",
  "image/avif",
  "image/jxl",
]);

export const ALWAYS_CONVERT_TO_JPEG_MIMES = new Set([
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "image/tif",
  "image/avif",
  "image/jxl",
]);

export function normalizeImageBaseMime(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function isProviderNativeImageMime(mimeType: string): boolean {
  return PROVIDER_NATIVE_IMAGE_MIMES.has(normalizeImageBaseMime(mimeType));
}

export function mustConvertImageMime(mimeType: string): boolean {
  return ALWAYS_CONVERT_TO_JPEG_MIMES.has(normalizeImageBaseMime(mimeType));
}

export function isCompressibleImageMime(mimeType: string): boolean {
  const base = normalizeImageBaseMime(mimeType);
  return SUPPORTED_SYNC_COMPRESS_MIMES.has(base) || SUPPORTED_ASYNC_COMPRESS_MIMES.has(base);
}

export function peekWebpDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  if (
    buffer.length < 30 ||
    buffer.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buffer.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return undefined;
  }
  const chunk = buffer.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && buffer.length >= 30) {
    const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
    const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (chunk === "VP8L" && buffer.length >= 25 && buffer[20] === 0x2f) {
    const b0 = buffer[21]!;
    const b1 = buffer[22]!;
    const b2 = buffer[23]!;
    const b3 = buffer[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (chunk === "VP8 " && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return undefined;
}

export function peekGifDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 10) return undefined;
  const sig = buffer.subarray(0, 6).toString("ascii");
  if (sig !== "GIF87a" && sig !== "GIF89a") return undefined;
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

export function decodeSyncImageBuffer(buffer: Buffer, baseMime: string): DecodedRgbaImage | undefined {
  if (baseMime === "image/png") {
    const decoded = PNG.sync.read(buffer);
    const data = new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
    return { data, width: decoded.width, height: decoded.height };
  }
  if (baseMime === "image/jpeg" || baseMime === "image/jpg") {
    const decoded = jpeg.decode(buffer, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: 1000,
      maxMemoryUsageInMB: 4096,
    });
    return { data: decoded.data, width: decoded.width, height: decoded.height };
  }
  if (baseMime === "image/gif") {
    const reader = new GifReader(buffer);
    if (reader.width <= 0 || reader.height <= 0) return undefined;
    const data = new Uint8Array(reader.width * reader.height * 4);
    reader.decodeAndBlitFrameRGBA(0, data);
    return {
      data,
      width: reader.width,
      height: reader.height,
      animated: reader.numFrames() > 1,
    };
  }
  if (baseMime === "image/bmp" || baseMime === "image/x-ms-bmp") {
    const decoded = bmp.decode(buffer, { toRGBA: true });
    if (decoded.width <= 0 || decoded.height <= 0) return undefined;
    const data = new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
    // bmp-ts fills alpha=0 for non-alpha BMPs (< 32bpp) and some 32bpp XRGB BMPs.
    let allZeroAlpha = decoded.bitPP < 32;
    if (!allZeroAlpha) {
      allZeroAlpha = true;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 0) {
          allZeroAlpha = false;
          break;
        }
      }
    }
    if (allZeroAlpha) {
      for (let i = 3; i < data.length; i += 4) data[i] = 255;
    }
    return { data, width: decoded.width, height: decoded.height };
  }
  if (baseMime === "image/tiff" || baseMime === "image/tif") {
    const ifds = UTIF.decode(buffer);
    const first = ifds[0];
    if (first === undefined) return undefined;
    UTIF.decodeImage(buffer, first);
    const rgba = UTIF.toRGBA8(first);
    if (first.width <= 0 || first.height <= 0) return undefined;
    const orientRaw = (first as unknown as Record<string, unknown>).t274;
    const orientation =
      Array.isArray(orientRaw) && typeof orientRaw[0] === "number" && orientRaw[0] >= 1 && orientRaw[0] <= 8
        ? orientRaw[0]
        : 1;
    return {
      data: new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength),
      width: first.width,
      height: first.height,
      orientation,
    };
  }
  return undefined;
}

function loadWasmBytes(pkgDecodeSpec: string, wasmRelativePath: string, seaAssetKey: string): Buffer | undefined {
  try {
    if (sea.isSea()) {
      const raw = sea.getRawAsset(seaAssetKey);
      return Buffer.from(raw);
    }
    const req = createRequire(import.meta.url);
    const decodeJsPath = req.resolve(pkgDecodeSpec);
    const wasmPath = path.join(path.dirname(decodeJsPath), wasmRelativePath);
    if (!fs.existsSync(wasmPath)) return undefined;
    return fs.readFileSync(wasmPath);
  } catch {
    return undefined;
  }
}

let webpInitPromise: Promise<boolean> | undefined;
let avifInitPromise: Promise<boolean> | undefined;
let jxlInitPromise: Promise<boolean> | undefined;

async function ensureWebpDecoder(): Promise<boolean> {
  if (webpInitPromise !== undefined) return await webpInitPromise;
  webpInitPromise = (async () => {
    const bytes = loadWasmBytes("@jsquash/webp/decode.js", path.join("codec", "dec", "webp_dec.wasm"), "webp_dec.wasm");
    if (bytes === undefined) return false;
    const mod = await WebAssembly.compile(new Uint8Array(bytes));
    await webpDecodeMod.init(mod);
    return true;
  })().catch(() => false);
  return await webpInitPromise;
}

async function ensureAvifDecoder(): Promise<boolean> {
  if (avifInitPromise !== undefined) return await avifInitPromise;
  avifInitPromise = (async () => {
    const bytes = loadWasmBytes("@jsquash/avif/decode.js", path.join("codec", "dec", "avif_dec.wasm"), "avif_dec.wasm");
    if (bytes === undefined) return false;
    const mod = await WebAssembly.compile(new Uint8Array(bytes));
    await avifDecodeMod.init(mod);
    return true;
  })().catch(() => false);
  return await avifInitPromise;
}

async function ensureJxlDecoder(): Promise<boolean> {
  if (jxlInitPromise !== undefined) return await jxlInitPromise;
  jxlInitPromise = (async () => {
    const bytes = loadWasmBytes("@jsquash/jxl/decode.js", path.join("codec", "dec", "jxl_dec.wasm"), "jxl_dec.wasm");
    if (bytes === undefined) return false;
    const mod = await WebAssembly.compile(new Uint8Array(bytes));
    await jxlDecodeMod.init(mod);
    return true;
  })().catch(() => false);
  return await jxlInitPromise;
}

function toExactArrayBuffer(buffer: Buffer): ArrayBuffer {
  const ab = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(ab).set(buffer);
  return ab;
}

interface AnimatedWebpFirstFrame {
  frameWebp: Buffer;
  canvasWidth: number;
  canvasHeight: number;
  frameX: number;
  frameY: number;
  backgroundRgba: readonly [number, number, number, number];
}

/**
 * Extracts the first frame of an animated WebP (RIFF VP8X + ANMF) as a standalone
 * still WebP container along with its canvas size, offset, and background color.
 */
function extractFirstAnimatedWebpFrame(buffer: Buffer): AnimatedWebpFirstFrame | undefined {
  if (
    buffer.length < 30 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return undefined;
  }
  let isAnimated = false;
  let canvasWidth = 0;
  let canvasHeight = 0;
  let backgroundRgba: [number, number, number, number] = [0, 0, 0, 0];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > buffer.length) break;

    if (fourcc === "VP8X" && chunkSize >= 10) {
      const flags = buffer[dataStart]!;
      isAnimated = (flags & 0x02) !== 0;
      canvasWidth = (buffer[dataStart + 4]! | (buffer[dataStart + 5]! << 8) | (buffer[dataStart + 6]! << 16)) + 1;
      canvasHeight = (buffer[dataStart + 7]! | (buffer[dataStart + 8]! << 8) | (buffer[dataStart + 9]! << 16)) + 1;
    } else if (fourcc === "ANIM" && chunkSize >= 4) {
      // ANIM background color is stored in BGRA byte order.
      backgroundRgba = [buffer[dataStart + 2]!, buffer[dataStart + 1]!, buffer[dataStart]!, buffer[dataStart + 3]!];
    } else if (fourcc === "ANMF" && isAnimated && chunkSize >= 24) {
      // ANMF header is 16 bytes: frameX(3), frameY(3), frameWidthMinus1(3), frameHeightMinus1(3), duration(3), flags(1).
      const frameX = (buffer[dataStart]! | (buffer[dataStart + 1]! << 8) | (buffer[dataStart + 2]! << 16)) * 2;
      const frameY = (buffer[dataStart + 3]! | (buffer[dataStart + 4]! << 8) | (buffer[dataStart + 5]! << 16)) * 2;
      const frameWMinus1 = buffer[dataStart + 6]! | (buffer[dataStart + 7]! << 8) | (buffer[dataStart + 8]! << 16);
      const frameHMinus1 = buffer[dataStart + 9]! | (buffer[dataStart + 10]! << 8) | (buffer[dataStart + 11]! << 16);
      let subOffset = dataStart + 16;
      let alphChunk: Buffer | undefined;
      let bitstreamChunk: Buffer | undefined;
      while (subOffset + 8 <= dataEnd) {
        const subFourcc = buffer.toString("ascii", subOffset, subOffset + 4);
        const subSize = buffer.readUInt32LE(subOffset + 4);
        const subEnd = subOffset + 8 + subSize;
        if (subEnd > dataEnd) break;
        const paddedLen = 8 + subSize + (subSize & 1);
        const slice = Buffer.alloc(paddedLen);
        buffer.copy(slice, 0, subOffset, Math.min(subEnd, dataEnd));
        if (subFourcc === "ALPH" && alphChunk === undefined) {
          alphChunk = slice;
        } else if ((subFourcc === "VP8 " || subFourcc === "VP8L") && bitstreamChunk === undefined) {
          bitstreamChunk = slice;
        }
        subOffset = subEnd + (subSize & 1);
      }
      if (bitstreamChunk === undefined) return undefined;
      const chunks: Buffer[] = [];
      if (alphChunk !== undefined) {
        const vp8x = Buffer.alloc(18);
        vp8x.write("VP8X", 0, "ascii");
        vp8x.writeUInt32LE(10, 4);
        vp8x[8] = 0x10; // alpha flag
        vp8x[12] = frameWMinus1 & 0xff;
        vp8x[13] = (frameWMinus1 >>> 8) & 0xff;
        vp8x[14] = (frameWMinus1 >>> 16) & 0xff;
        vp8x[15] = frameHMinus1 & 0xff;
        vp8x[16] = (frameHMinus1 >>> 8) & 0xff;
        vp8x[17] = (frameHMinus1 >>> 16) & 0xff;
        chunks.push(vp8x, alphChunk, bitstreamChunk);
      } else {
        chunks.push(bitstreamChunk);
      }
      const payloadLen = chunks.reduce((sum, c) => sum + c.length, 0);
      const header = Buffer.alloc(12);
      header.write("RIFF", 0, "ascii");
      header.writeUInt32LE(4 + payloadLen, 4);
      header.write("WEBP", 8, "ascii");
      return {
        frameWebp: Buffer.concat([header, ...chunks]),
        canvasWidth: canvasWidth > 0 ? canvasWidth : frameWMinus1 + 1,
        canvasHeight: canvasHeight > 0 ? canvasHeight : frameHMinus1 + 1,
        frameX,
        frameY,
        backgroundRgba,
      };
    }
    offset = dataEnd + (chunkSize & 1);
  }
  return undefined;
}

export async function decodeAsyncImageBuffer(buffer: Buffer, baseMime: string): Promise<DecodedRgbaImage | undefined> {
  if (SUPPORTED_SYNC_COMPRESS_MIMES.has(baseMime)) {
    return decodeSyncImageBuffer(buffer, baseMime);
  }
  if (baseMime === "image/webp") {
    if (!(await ensureWebpDecoder())) return undefined;
    const animatedFirstFrame = extractFirstAnimatedWebpFrame(buffer);
    const decodeTarget = animatedFirstFrame?.frameWebp ?? buffer;
    const imgData = await webpDecodeMod.default(toExactArrayBuffer(decodeTarget));
    if (imgData.width <= 0 || imgData.height <= 0) return undefined;
    const frameRgba = new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
    if (
      animatedFirstFrame !== undefined &&
      (imgData.width !== animatedFirstFrame.canvasWidth ||
        imgData.height !== animatedFirstFrame.canvasHeight ||
        animatedFirstFrame.frameX !== 0 ||
        animatedFirstFrame.frameY !== 0)
    ) {
      const cw = animatedFirstFrame.canvasWidth;
      const ch = animatedFirstFrame.canvasHeight;
      const canvas = new Uint8Array(cw * ch * 4);
      const [bgR, bgG, bgB, bgA] = animatedFirstFrame.backgroundRgba;
      if (bgR !== 0 || bgG !== 0 || bgB !== 0 || bgA !== 0) {
        for (let i = 0; i < canvas.length; i += 4) {
          canvas[i] = bgR;
          canvas[i + 1] = bgG;
          canvas[i + 2] = bgB;
          canvas[i + 3] = bgA;
        }
      }
      const copyW = Math.min(imgData.width, Math.max(0, cw - animatedFirstFrame.frameX));
      const copyH = Math.min(imgData.height, Math.max(0, ch - animatedFirstFrame.frameY));
      for (let y = 0; y < copyH; y++) {
        const srcRowStart = y * imgData.width * 4;
        const dstRowStart = ((animatedFirstFrame.frameY + y) * cw + animatedFirstFrame.frameX) * 4;
        canvas.set(frameRgba.subarray(srcRowStart, srcRowStart + copyW * 4), dstRowStart);
      }
      return {
        data: canvas,
        width: cw,
        height: ch,
        animated: true,
      };
    }
    return {
      data: frameRgba,
      width: imgData.width,
      height: imgData.height,
      ...(animatedFirstFrame === undefined ? {} : { animated: true }),
    };
  }
  if (baseMime === "image/avif") {
    if (!(await ensureAvifDecoder())) return undefined;
    const imgData = await avifDecodeMod.default(toExactArrayBuffer(buffer));
    if (imgData === null || imgData.width <= 0 || imgData.height <= 0) return undefined;
    return {
      data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
      width: imgData.width,
      height: imgData.height,
    };
  }
  if (baseMime === "image/jxl") {
    if (!(await ensureJxlDecoder())) return undefined;
    const imgData = await jxlDecodeMod.default(toExactArrayBuffer(buffer));
    if (imgData.width <= 0 || imgData.height <= 0) return undefined;
    return {
      data: new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength),
      width: imgData.width,
      height: imgData.height,
    };
  }
  return undefined;
}
