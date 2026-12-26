import * as fs from "node:fs";
import * as sea from "node:sea";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import * as jpeg from "jpeg-js";
import { abortError, throwIfAborted } from "./abort.js";
import {
  ALWAYS_CONVERT_TO_JPEG_MIMES,
  decodeAsyncImageBuffer,
  decodeSyncImageBuffer,
  isCompressibleImageMime,
  normalizeImageBaseMime,
  peekGifDimensions,
  peekWebpDimensions,
  type DecodedRgbaImage,
} from "./imageDecoders.js";
import {
  applyExifOrientation,
  describeMetadataSegments,
  extractJpegMetadata,
  extractPngMetadataAsJpegSegments,
  extractWebpMetadata,
  injectJpegMetadataSegments,
  prepareMetadataSegmentsForReencode,
  type ExtractedMetadata,
} from "./imageMetadata.js";

export const IMAGE_MAX_SHORT_EDGE = 720;
export const IMAGE_JPEG_QUALITY = 80;
export const IMAGE_SECONDARY_QUALITY = 60;
export const IMAGE_QUALITY_STEPS = [80, 60] as const;
export const IMAGE_RES_STEPDOWN_FACTOR = 0.75;
export const IMAGE_MAX_OUTPUT_BYTES = 500 * 1024;
export const SMALL_PNG_KEEP_BYTES = 64 * 1024;

export const CHECKERBOARD_TILE_PX = 8;
export const CHECKERBOARD_LIGHT = 212;
export const CHECKERBOARD_DARK = 172;

const MIN_AUTOMATIC_SHORT_EDGE = 350;
const MIN_AUTOMATIC_QUALITY = 40;
// JPEG stores each dimension in an unsigned 16-bit field.
const MAX_JPEG_DIMENSION = 0xffff;
const WORKER_IDLE_TIMEOUT_MS = 5_000;
const WORKER_SEA_ASSET_KEY = "imageCompressWorker.cjs";

export interface ImageCompressOptions {
  maxShortEdge?: number;
  quality?: number;
  maxOutputBytes?: number;
  smallPngKeepBytes?: number;
  forceConvert?: boolean;
  precomputedBase64?: string;
  signal?: AbortSignal;
}

export interface CompressedImageResult {
  mimeType: string;
  data: string;
  rawBytes: number;
  originalBytes: number;
  originalMimeType: string;
  exceedsResolutionLimit?: true;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  converted: boolean;
  resized: boolean;
  transparencyFlattened: boolean;
  removedMetadata?: string[];
  note?: string;
}

function peekPngDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 24) return undefined;
  if (
    buffer[0] !== 0x89 ||
    buffer[1] !== 0x50 ||
    buffer[2] !== 0x4e ||
    buffer[3] !== 0x47 ||
    buffer[4] !== 0x0d ||
    buffer[5] !== 0x0a ||
    buffer[6] !== 0x1a ||
    buffer[7] !== 0x0a
  ) {
    return undefined;
  }
  if (buffer.subarray(12, 16).toString("ascii") !== "IHDR") return undefined;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return undefined;
  return { width, height };
}

function peekJpegDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 1 < buffer.length) {
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return undefined;
    const marker = buffer[offset]!;
    offset += 1;
    if (marker === 0xda) return undefined; // Start of Scan: stop before entropy-coded data.
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buffer.length) return undefined;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return undefined;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7) return undefined;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return undefined;
      return { width, height };
    }
    offset += segmentLength;
  }
  return undefined;
}

/**
 * Scales an image by its short edge (like ffmpeg `scale=-1:720`), preserving
 * the original aspect ratio without upscaling smaller images. The encoded
 * dimensions fit JPEG's dimension fields.
 */
export function targetScaledDimensions(
  width: number,
  height: number,
  maxShortEdge = IMAGE_MAX_SHORT_EDGE,
): { width: number; height: number; resized: boolean } {
  const shortSide = Math.min(width, height);
  const longSide = Math.max(width, height);
  const scale = Math.min(1, maxShortEdge / shortSide, MAX_JPEG_DIMENSION / longSide);
  if (scale >= 1) return { width, height, resized: false };
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

function hasAnyTransparency(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! < 255) return true;
  }
  return false;
}

function checkerColor(x: number, y: number): number {
  return (((x >> 3) + (y >> 3)) & 1) === 0 ? CHECKERBOARD_LIGHT : CHECKERBOARD_DARK;
}

function compositeRgbaOnCheckerboard(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = row + x * 4;
      const a = rgba[idx + 3]!;
      if (a === 255) {
        out[idx] = rgba[idx]!;
        out[idx + 1] = rgba[idx + 1]!;
        out[idx + 2] = rgba[idx + 2]!;
        out[idx + 3] = 255;
      } else {
        const bg = checkerColor(x, y);
        if (a === 0) {
          out[idx] = bg;
          out[idx + 1] = bg;
          out[idx + 2] = bg;
          out[idx + 3] = 255;
        } else {
          const invA = 255 - a;
          out[idx] = Math.round((rgba[idx]! * a + bg * invA) / 255);
          out[idx + 1] = Math.round((rgba[idx + 1]! * a + bg * invA) / 255);
          out[idx + 2] = Math.round((rgba[idx + 2]! * a + bg * invA) / 255);
          out[idx + 3] = 255;
        }
      }
    }
  }
  return out;
}

function downscaleOpaqueRgbaArea(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const horiz = new Float32Array(dstW * srcH * 3);
  const xStarts = new Int32Array(dstW);
  const xEnds = new Int32Array(dstW);
  const xStartFrac = new Float32Array(dstW);
  const xEndFrac = new Float32Array(dstW);
  const xInvSpan = new Float32Array(dstW);
  for (let dx = 0; dx < dstW; dx++) {
    const x0 = (dx * srcW) / dstW;
    const x1 = ((dx + 1) * srcW) / dstW;
    const ix0 = Math.floor(x0);
    const ix1 = Math.min(srcW - 1, Math.ceil(x1) - 1);
    xStarts[dx] = ix0;
    xEnds[dx] = ix1;
    xStartFrac[dx] = ix0 === ix1 ? x1 - x0 : ix0 + 1 - x0;
    xEndFrac[dx] = ix0 === ix1 ? 0 : x1 - ix1;
    xInvSpan[dx] = 1 / (x1 - x0);
  }

  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const dstRow = y * dstW * 3;
    for (let dx = 0; dx < dstW; dx++) {
      const ix0 = xStarts[dx]!;
      const ix1 = xEnds[dx]!;
      const inv = xInvSpan[dx]!;
      let r = 0;
      let g = 0;
      let b = 0;
      if (ix0 === ix1) {
        const p = srcRow + ix0 * 4;
        r = src[p]!;
        g = src[p + 1]!;
        b = src[p + 2]!;
      } else {
        const w0 = xStartFrac[dx]!;
        let p = srcRow + ix0 * 4;
        r += src[p]! * w0;
        g += src[p + 1]! * w0;
        b += src[p + 2]! * w0;
        for (let ix = ix0 + 1; ix < ix1; ix++) {
          p = srcRow + ix * 4;
          r += src[p]!;
          g += src[p + 1]!;
          b += src[p + 2]!;
        }
        const w1 = xEndFrac[dx]!;
        if (w1 > 0) {
          p = srcRow + ix1 * 4;
          r += src[p]! * w1;
          g += src[p + 1]! * w1;
          b += src[p + 2]! * w1;
        }
        r *= inv;
        g *= inv;
        b *= inv;
      }
      const out = dstRow + dx * 3;
      horiz[out] = r;
      horiz[out + 1] = g;
      horiz[out + 2] = b;
    }
  }

  const dst = new Uint8Array(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy++) {
    const y0 = (dy * srcH) / dstH;
    const y1 = ((dy + 1) * srcH) / dstH;
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(srcH - 1, Math.ceil(y1) - 1);
    const inv = 1 / (y1 - y0);
    const dstRow = dy * dstW * 4;
    if (iy0 === iy1) {
      const srcRow = iy0 * dstW * 3;
      for (let dx = 0; dx < dstW; dx++) {
        const s = srcRow + dx * 3;
        const d = dstRow + dx * 4;
        dst[d] = Math.min(255, Math.max(0, Math.round(horiz[s]!)));
        dst[d + 1] = Math.min(255, Math.max(0, Math.round(horiz[s + 1]!)));
        dst[d + 2] = Math.min(255, Math.max(0, Math.round(horiz[s + 2]!)));
        dst[d + 3] = 255;
      }
    } else {
      const w0 = iy0 + 1 - y0;
      const w1 = y1 - iy1;
      for (let dx = 0; dx < dstW; dx++) {
        let s = iy0 * dstW * 3 + dx * 3;
        let r = horiz[s]! * w0;
        let g = horiz[s + 1]! * w0;
        let b = horiz[s + 2]! * w0;
        for (let iy = iy0 + 1; iy < iy1; iy++) {
          s = iy * dstW * 3 + dx * 3;
          r += horiz[s]!;
          g += horiz[s + 1]!;
          b += horiz[s + 2]!;
        }
        if (w1 > 0) {
          s = iy1 * dstW * 3 + dx * 3;
          r += horiz[s]! * w1;
          g += horiz[s + 1]! * w1;
          b += horiz[s + 2]! * w1;
        }
        const d = dstRow + dx * 4;
        dst[d] = Math.min(255, Math.max(0, Math.round(r * inv)));
        dst[d + 1] = Math.min(255, Math.max(0, Math.round(g * inv)));
        dst[d + 2] = Math.min(255, Math.max(0, Math.round(b * inv)));
        dst[d + 3] = 255;
      }
    }
  }
  return dst;
}

function downscaleRgbaOnCheckerboardArea(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const horiz = new Float32Array(dstW * srcH * 4);
  const xStarts = new Int32Array(dstW);
  const xEnds = new Int32Array(dstW);
  const xStartFrac = new Float32Array(dstW);
  const xEndFrac = new Float32Array(dstW);
  const xInvSpan = new Float32Array(dstW);
  for (let dx = 0; dx < dstW; dx++) {
    const x0 = (dx * srcW) / dstW;
    const x1 = ((dx + 1) * srcW) / dstW;
    const ix0 = Math.floor(x0);
    const ix1 = Math.min(srcW - 1, Math.ceil(x1) - 1);
    xStarts[dx] = ix0;
    xEnds[dx] = ix1;
    xStartFrac[dx] = ix0 === ix1 ? x1 - x0 : ix0 + 1 - x0;
    xEndFrac[dx] = ix0 === ix1 ? 0 : x1 - ix1;
    xInvSpan[dx] = 1 / (x1 - x0);
  }

  for (let y = 0; y < srcH; y++) {
    const srcRow = y * srcW * 4;
    const dstRow = y * dstW * 4;
    for (let dx = 0; dx < dstW; dx++) {
      const ix0 = xStarts[dx]!;
      const ix1 = xEnds[dx]!;
      const inv = xInvSpan[dx]!;
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      if (ix0 === ix1) {
        const p = srcRow + ix0 * 4;
        const aNorm = src[p + 3]! / 255;
        pr = src[p]! * aNorm;
        pg = src[p + 1]! * aNorm;
        pb = src[p + 2]! * aNorm;
        pa = aNorm;
      } else {
        const w0 = xStartFrac[dx]!;
        let p = srcRow + ix0 * 4;
        let aNorm = src[p + 3]! / 255;
        pr += src[p]! * aNorm * w0;
        pg += src[p + 1]! * aNorm * w0;
        pb += src[p + 2]! * aNorm * w0;
        pa += aNorm * w0;
        for (let ix = ix0 + 1; ix < ix1; ix++) {
          p = srcRow + ix * 4;
          aNorm = src[p + 3]! / 255;
          pr += src[p]! * aNorm;
          pg += src[p + 1]! * aNorm;
          pb += src[p + 2]! * aNorm;
          pa += aNorm;
        }
        const w1 = xEndFrac[dx]!;
        if (w1 > 0) {
          p = srcRow + ix1 * 4;
          aNorm = src[p + 3]! / 255;
          pr += src[p]! * aNorm * w1;
          pg += src[p + 1]! * aNorm * w1;
          pb += src[p + 2]! * aNorm * w1;
          pa += aNorm * w1;
        }
        pr *= inv;
        pg *= inv;
        pb *= inv;
        pa *= inv;
      }
      const out = dstRow + dx * 4;
      horiz[out] = pr;
      horiz[out + 1] = pg;
      horiz[out + 2] = pb;
      horiz[out + 3] = pa;
    }
  }

  const dst = new Uint8Array(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy++) {
    const y0 = (dy * srcH) / dstH;
    const y1 = ((dy + 1) * srcH) / dstH;
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(srcH - 1, Math.ceil(y1) - 1);
    const inv = 1 / (y1 - y0);
    const dstRow = dy * dstW * 4;
    const w0 = iy0 === iy1 ? y1 - y0 : iy0 + 1 - y0;
    const w1 = iy0 === iy1 ? 0 : y1 - iy1;
    for (let dx = 0; dx < dstW; dx++) {
      let s = iy0 * dstW * 4 + dx * 4;
      let pr: number;
      let pg: number;
      let pb: number;
      let pa: number;
      if (iy0 === iy1) {
        pr = horiz[s]!;
        pg = horiz[s + 1]!;
        pb = horiz[s + 2]!;
        pa = horiz[s + 3]!;
      } else {
        pr = horiz[s]! * w0;
        pg = horiz[s + 1]! * w0;
        pb = horiz[s + 2]! * w0;
        pa = horiz[s + 3]! * w0;
        for (let iy = iy0 + 1; iy < iy1; iy++) {
          s = iy * dstW * 4 + dx * 4;
          pr += horiz[s]!;
          pg += horiz[s + 1]!;
          pb += horiz[s + 2]!;
          pa += horiz[s + 3]!;
        }
        if (w1 > 0) {
          s = iy1 * dstW * 4 + dx * 4;
          pr += horiz[s]! * w1;
          pg += horiz[s + 1]! * w1;
          pb += horiz[s + 2]! * w1;
          pa += horiz[s + 3]! * w1;
        }
        pr *= inv;
        pg *= inv;
        pb *= inv;
        pa *= inv;
      }
      const bg = checkerColor(dx, dy);
      const invAlpha = Math.max(0, 1 - pa);
      const d = dstRow + dx * 4;
      dst[d] = Math.min(255, Math.max(0, Math.round(pr + bg * invAlpha)));
      dst[d + 1] = Math.min(255, Math.max(0, Math.round(pg + bg * invAlpha)));
      dst[d + 2] = Math.min(255, Math.max(0, Math.round(pb + bg * invAlpha)));
      dst[d + 3] = 255;
    }
  }
  return dst;
}

export function formatImageCompressionNote(result: {
  converted: boolean;
  resized: boolean;
  transparencyFlattened: boolean;
  animated?: boolean;
  removedMetadata?: readonly string[];
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  originalMimeType: string;
  mimeType: string;
}): string | undefined {
  const mimeChanged = normalizeImageBaseMime(result.originalMimeType) !== normalizeImageBaseMime(result.mimeType);
  const parts: string[] = [];
  if (
    result.resized &&
    result.originalWidth !== undefined &&
    result.originalHeight !== undefined &&
    result.width !== undefined &&
    result.height !== undefined
  ) {
    parts.push(
      `resized from ${result.originalWidth}x${result.originalHeight} to ${result.width}x${result.height}${mimeChanged ? " and converted to JPEG" : ""}. If clicking or referencing pixel coordinates, scale them from ${result.width}x${result.height} back to ${result.originalWidth}x${result.originalHeight} (x * ${result.originalWidth}/${result.width}, y * ${result.originalHeight}/${result.height})`,
    );
  } else if (result.transparencyFlattened || result.animated) {
    parts.push("converted to JPEG");
  }
  if (result.animated) {
    parts.push("first frame extracted from animated image");
  }
  if (result.transparencyFlattened) {
    parts.push("transparency was replaced with a subtle gray checkerboard background");
  }
  if (result.removedMetadata !== undefined && result.removedMetadata.length > 0) {
    parts.push(`metadata removed to fit size limit (${result.removedMetadata.join(", ")})`);
  }
  if (parts.length === 0) return undefined;
  return `[Image note: ${parts.join("; ")}.]`;
}

function passthrough(buffer: Buffer, mimeType: string, base64?: string): CompressedImageResult {
  return {
    mimeType,
    data: base64 ?? buffer.toString("base64"),
    rawBytes: buffer.length,
    originalBytes: buffer.length,
    originalMimeType: mimeType,
    converted: false,
    resized: false,
    transparencyFlattened: false,
  };
}

function quickSkipCheck(
  buffer: Buffer,
  mimeType: string,
  options: ImageCompressOptions,
): CompressedImageResult | undefined {
  if (buffer.length === 0) return passthrough(buffer, mimeType, options.precomputedBase64);
  const baseMime = normalizeImageBaseMime(mimeType);
  if (!isCompressibleImageMime(baseMime)) {
    return passthrough(buffer, mimeType, options.precomputedBase64);
  }
  if (options.forceConvert === true) return undefined;
  const maxShortEdge = options.maxShortEdge ?? IMAGE_MAX_SHORT_EDGE;
  const maxOutputBytes = options.maxOutputBytes ?? IMAGE_MAX_OUTPUT_BYTES;
  const smallPngKeepBytes = options.smallPngKeepBytes ?? SMALL_PNG_KEEP_BYTES;

  if (baseMime === "image/png") {
    const dims = peekPngDimensions(buffer);
    if (dims === undefined) return passthrough(buffer, mimeType, options.precomputedBase64);
    const target = targetScaledDimensions(dims.width, dims.height, maxShortEdge);
    if (!target.resized && buffer.length <= smallPngKeepBytes) {
      return {
        ...passthrough(buffer, mimeType, options.precomputedBase64),
        width: dims.width,
        height: dims.height,
        originalWidth: dims.width,
        originalHeight: dims.height,
      };
    }
    return undefined;
  }

  if (baseMime === "image/jpeg" || baseMime === "image/jpg") {
    const dims = peekJpegDimensions(buffer);
    if (dims === undefined) return passthrough(buffer, mimeType, options.precomputedBase64);
    const target = targetScaledDimensions(dims.width, dims.height, maxShortEdge);
    // Keep already-compact JPEGs untouched; still re-encode if oversized in bytes.
    if (!target.resized && buffer.length <= maxOutputBytes) {
      return {
        ...passthrough(buffer, mimeType, options.precomputedBase64),
        width: dims.width,
        height: dims.height,
        originalWidth: dims.width,
        originalHeight: dims.height,
      };
    }
    return undefined;
  }

  if (baseMime === "image/webp") {
    const dims = peekWebpDimensions(buffer);
    if (dims === undefined) return passthrough(buffer, mimeType, options.precomputedBase64);
    const target = targetScaledDimensions(dims.width, dims.height, maxShortEdge);
    if (!target.resized && buffer.length <= smallPngKeepBytes) {
      return {
        ...passthrough(buffer, mimeType, options.precomputedBase64),
        width: dims.width,
        height: dims.height,
        originalWidth: dims.width,
        originalHeight: dims.height,
      };
    }
    return undefined;
  }

  if (baseMime === "image/gif") {
    const dims = peekGifDimensions(buffer);
    if (dims === undefined) return passthrough(buffer, mimeType, options.precomputedBase64);
    const target = targetScaledDimensions(dims.width, dims.height, maxShortEdge);
    if (!target.resized && buffer.length <= smallPngKeepBytes) {
      return {
        ...passthrough(buffer, mimeType, options.precomputedBase64),
        width: dims.width,
        height: dims.height,
        originalWidth: dims.width,
        originalHeight: dims.height,
      };
    }
    return undefined;
  }

  return undefined;
}

function extractMetadataForFormat(buffer: Buffer, baseMime: string): ExtractedMetadata {
  if (baseMime === "image/png") return extractPngMetadataAsJpegSegments(buffer);
  if (baseMime === "image/jpeg" || baseMime === "image/jpg") return extractJpegMetadata(buffer);
  if (baseMime === "image/webp") return extractWebpMetadata(buffer);
  return { orientation: 1, segments: [] };
}

function encodeWithQualityStepDown(
  orientedRgba: Uint8Array,
  originalWidth: number,
  originalHeight: number,
  initialWidth: number,
  initialHeight: number,
  hasTransparency: boolean,
  metadata: ExtractedMetadata,
  orientationApplied: boolean,
  options: { startQuality: number; maxOutputBytes: number },
): { buffer: Buffer; width: number; height: number; metadataRemoved: boolean } {
  // Quality ladder at each resolution: startQuality (default 80), then 60 (never exceeding startQuality).
  const qualityPair: number[] =
    options.startQuality > IMAGE_SECONDARY_QUALITY
      ? [options.startQuality, IMAGE_SECONDARY_QUALITY]
      : [options.startQuality];

  const prepareRgba = (targetW: number, targetH: number): Uint8Array => {
    const resized = targetW !== originalWidth || targetH !== originalHeight;
    if (resized) {
      return hasTransparency
        ? downscaleRgbaOnCheckerboardArea(orientedRgba, originalWidth, originalHeight, targetW, targetH)
        : downscaleOpaqueRgbaArea(orientedRgba, originalWidth, originalHeight, targetW, targetH);
    }
    return hasTransparency
      ? compositeRgbaOnCheckerboard(orientedRgba, originalWidth, originalHeight)
      : orientedRgba;
  };

  const encodeAt = (rgba: Uint8Array, w: number, h: number, q: number, includeMetadata: boolean): Buffer => {
    const encoded = jpeg.encode({ data: rgba, width: w, height: h }, q);
    let jpegBuf: Buffer = Buffer.isBuffer(encoded.data) ? encoded.data : Buffer.from(encoded.data);
    if (includeMetadata && metadata.segments.length > 0) {
      const prepared = prepareMetadataSegmentsForReencode(metadata.segments, w, h, {
        resetOrientation: orientationApplied,
        updateDimensions: w !== originalWidth || h !== originalHeight || orientationApplied,
      });
      jpegBuf = injectJpegMetadataSegments(jpegBuf, prepared);
    }
    return jpegBuf;
  };

  const hasMetadata = metadata.segments.length > 0;
  let curW = initialWidth;
  let curH = initialHeight;
  let curRgba = prepareRgba(curW, curH);
  let bestBuf: Buffer | undefined;

  // 1. Initial resolution with metadata preserved: 80% -> 60%.
  for (const q of qualityPair) {
    bestBuf = encodeAt(curRgba, curW, curH, q, true);
    if (bestBuf.length <= options.maxOutputBytes) {
      return { buffer: bestBuf, width: curW, height: curH, metadataRemoved: false };
    }
  }

  // 2. If metadata was present and still over budget, strip metadata and retry 80% -> 60% at initial resolution.
  if (hasMetadata) {
    for (const q of qualityPair) {
      bestBuf = encodeAt(curRgba, curW, curH, q, false);
      if (bestBuf.length <= options.maxOutputBytes) {
        return { buffer: bestBuf, width: curW, height: curH, metadataRemoved: true };
      }
    }
  }

  // 3. Step resolution down by 25% per pass (same aspect ratio) without metadata: 80% -> 60% at each step.
  for (let pass = 0; pass < 20 && Math.min(curW, curH) > MIN_AUTOMATIC_SHORT_EDGE; pass++) {
    const shortSide = Math.min(curW, curH);
    const shrink = Math.max(MIN_AUTOMATIC_SHORT_EDGE / shortSide, IMAGE_RES_STEPDOWN_FACTOR);
    const nextW = Math.max(1, Math.round(curW * shrink));
    const nextH = Math.max(1, Math.round(curH * shrink));
    if (nextW === curW && nextH === curH) break;
    curW = nextW;
    curH = nextH;
    curRgba = prepareRgba(curW, curH);
    for (const q of qualityPair) {
      bestBuf = encodeAt(curRgba, curW, curH, q, false);
      if (bestBuf.length <= options.maxOutputBytes) {
        return { buffer: bestBuf, width: curW, height: curH, metadataRemoved: hasMetadata };
      }
    }
  }

  // 4. Last resort at the minimum resolution floor if still over budget: try lower qualities without exceeding startQuality.
  const lowestTried = qualityPair[qualityPair.length - 1] ?? options.startQuality;
  const floorFallbacks = [45, MIN_AUTOMATIC_QUALITY];
  for (const q of floorFallbacks.filter((quality) => quality < lowestTried)) {
    bestBuf = encodeAt(curRgba, curW, curH, q, false);
    if (bestBuf.length <= options.maxOutputBytes) {
      return { buffer: bestBuf, width: curW, height: curH, metadataRemoved: hasMetadata };
    }
  }

  return { buffer: bestBuf!, width: curW, height: curH, metadataRemoved: hasMetadata };
}

function finalizeDecodedToJpeg(
  decoded: DecodedRgbaImage,
  buffer: Buffer,
  mimeType: string,
  baseMime: string,
  metadata: ExtractedMetadata,
  options: ImageCompressOptions,
): CompressedImageResult {
  const maxShortEdge = options.maxShortEdge ?? IMAGE_MAX_SHORT_EDGE;
  const requestedQuality = options.quality ?? IMAGE_JPEG_QUALITY;
  const startQuality = Math.max(MIN_AUTOMATIC_QUALITY, requestedQuality);
  const maxOutputBytes = options.maxOutputBytes ?? IMAGE_MAX_OUTPUT_BYTES;
  const smallPngKeepBytes = options.smallPngKeepBytes ?? SMALL_PNG_KEEP_BYTES;
  const mustConvert = options.forceConvert === true || ALWAYS_CONVERT_TO_JPEG_MIMES.has(baseMime);

  const effectiveOrientation =
    metadata.orientation > 1
      ? metadata.orientation
      : decoded.orientation !== undefined && decoded.orientation > 1
        ? decoded.orientation
        : 1;
  const oriented = applyExifOrientation(decoded.data, decoded.width, decoded.height, effectiveOrientation);
  const originalWidth = oriented.width;
  const originalHeight = oriented.height;
  const target = targetScaledDimensions(originalWidth, originalHeight, maxShortEdge);
  if (
    Math.min(originalWidth, originalHeight) >= MIN_AUTOMATIC_SHORT_EDGE &&
    Math.min(target.width, target.height) < MIN_AUTOMATIC_SHORT_EDGE
  ) {
    return { ...passthrough(buffer, mimeType, options.precomputedBase64), exceedsResolutionLimit: true };
  }

  if (!mustConvert && !target.resized && baseMime !== "image/jpeg" && baseMime !== "image/jpg" && buffer.length <= smallPngKeepBytes) {
    return {
      ...passthrough(buffer, mimeType, options.precomputedBase64),
      width: originalWidth,
      height: originalHeight,
      originalWidth,
      originalHeight,
    };
  }
  if (!mustConvert && !target.resized && (baseMime === "image/jpeg" || baseMime === "image/jpg") && buffer.length <= maxOutputBytes) {
    return {
      ...passthrough(buffer, mimeType, options.precomputedBase64),
      width: originalWidth,
      height: originalHeight,
      originalWidth,
      originalHeight,
    };
  }

  const hasTransparency =
    baseMime !== "image/jpeg" && baseMime !== "image/jpg" && hasAnyTransparency(oriented.data);
  const encoded = encodeWithQualityStepDown(
    oriented.data,
    originalWidth,
    originalHeight,
    target.width,
    target.height,
    hasTransparency,
    metadata,
    effectiveOrientation > 1,
    { startQuality, maxOutputBytes },
  );

  // Never grow a provider-compatible format when orientation did not change,
  // dimensions fit JPEG's dimension fields, and original fits within budget.
  if (
    !mustConvert &&
    effectiveOrientation <= 1 &&
    Math.max(originalWidth, originalHeight) <= MAX_JPEG_DIMENSION &&
    encoded.buffer.length >= buffer.length &&
    buffer.length <= maxOutputBytes
  ) {
    return {
      ...passthrough(buffer, mimeType, options.precomputedBase64),
      width: originalWidth,
      height: originalHeight,
      originalWidth,
      originalHeight,
    };
  }

  const resized = encoded.width !== originalWidth || encoded.height !== originalHeight;
  const removedMetadata =
    encoded.metadataRemoved && metadata.segments.length > 0
      ? describeMetadataSegments(metadata.segments)
      : undefined;
  const result: CompressedImageResult = {
    mimeType: "image/jpeg",
    data: encoded.buffer.toString("base64"),
    rawBytes: encoded.buffer.length,
    originalBytes: buffer.length,
    originalMimeType: mimeType,
    width: encoded.width,
    height: encoded.height,
    originalWidth,
    originalHeight,
    converted: true,
    resized,
    transparencyFlattened: hasTransparency,
    ...(removedMetadata === undefined || removedMetadata.length === 0 ? {} : { removedMetadata }),
  };
  const note = formatImageCompressionNote({
    ...result,
    ...(decoded.animated === true ? { animated: true } : {}),
  });
  if (note !== undefined) result.note = note;
  return result;
}

export function compressImageBuffer(
  buffer: Buffer,
  mimeType: string,
  options: ImageCompressOptions = {},
): CompressedImageResult {
  const skipped = quickSkipCheck(buffer, mimeType, options);
  if (skipped !== undefined) return skipped;

  const baseMime = normalizeImageBaseMime(mimeType);
  try {
    const metadata = extractMetadataForFormat(buffer, baseMime);
    const decoded = decodeSyncImageBuffer(buffer, baseMime);
    if (decoded === undefined) {
      return passthrough(buffer, mimeType, options.precomputedBase64);
    }
    return finalizeDecodedToJpeg(decoded, buffer, mimeType, baseMime, metadata, options);
  } catch {
    return passthrough(buffer, mimeType, options.precomputedBase64);
  }
}

export async function compressImageBufferInProcessAsync(
  buffer: Buffer,
  mimeType: string,
  options: ImageCompressOptions = {},
): Promise<CompressedImageResult> {
  const skipped = quickSkipCheck(buffer, mimeType, options);
  if (skipped !== undefined) return skipped;

  const baseMime = normalizeImageBaseMime(mimeType);
  try {
    const metadata = extractMetadataForFormat(buffer, baseMime);
    const decoded = await decodeAsyncImageBuffer(buffer, baseMime);
    if (decoded === undefined) {
      return passthrough(buffer, mimeType, options.precomputedBase64);
    }
    return finalizeDecodedToJpeg(decoded, buffer, mimeType, baseMime, metadata, options);
  } catch {
    return passthrough(buffer, mimeType, options.precomputedBase64);
  }
}

export function compressImageBase64(
  data: string,
  mimeType: string,
  options: Omit<ImageCompressOptions, "precomputedBase64"> = {},
): CompressedImageResult {
  const baseMime = normalizeImageBaseMime(mimeType);
  if (!isCompressibleImageMime(baseMime)) {
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const rawBytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
    return {
      mimeType,
      data,
      rawBytes,
      originalBytes: rawBytes,
      originalMimeType: mimeType,
      converted: false,
      resized: false,
      transparencyFlattened: false,
    };
  }
  const buffer = Buffer.from(data, "base64");
  return compressImageBuffer(buffer, mimeType, { ...options, precomputedBase64: data });
}

interface WorkerRequest {
  id: number;
  buffer: Uint8Array;
  mimeType: string;
  options: {
    maxShortEdge?: number;
    quality?: number;
    maxOutputBytes?: number;
    smallPngKeepBytes?: number;
    forceConvert?: boolean;
  };
}

interface WorkerResponse {
  id: number;
  result?: CompressedImageResult;
  error?: string;
}

interface PendingJob {
  worker: Worker;
  resolve: (result: CompressedImageResult) => void;
  reject: (error: Error) => void;
}

let sharedWorker: Worker | undefined;
let workerIdleTimer: NodeJS.Timeout | undefined;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function clearWorkerIdleTimer(): void {
  if (workerIdleTimer !== undefined) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = undefined;
  }
}

function hasPendingForWorker(worker: Worker): boolean {
  for (const job of pendingJobs.values()) {
    if (job.worker === worker) return true;
  }
  return false;
}

function scheduleWorkerIdleShutdown(): void {
  clearWorkerIdleTimer();
  const active = sharedWorker;
  if (active === undefined || hasPendingForWorker(active)) return;
  active.unref();
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = undefined;
    if (sharedWorker === active && !hasPendingForWorker(active)) {
      sharedWorker = undefined;
      void active.terminate();
    }
  }, WORKER_IDLE_TIMEOUT_MS);
  workerIdleTimer.unref();
}

function failPendingForWorker(worker: Worker, error: Error): void {
  const entries: PendingJob[] = [];
  for (const [id, job] of pendingJobs) {
    if (job.worker === worker) {
      pendingJobs.delete(id);
      entries.push(job);
    }
  }
  for (const job of entries) job.reject(error);
}

function spawnCompressionWorker(): Worker | undefined {
  if (sharedWorker !== undefined) return sharedWorker;
  let worker: Worker | undefined;
  try {
    if (sea.isSea()) {
      const code = sea.getAsset(WORKER_SEA_ASSET_KEY, "utf8");
      if (typeof code === "string" && code.length > 0) {
        worker = new Worker(code, { eval: true });
      }
    } else if (typeof import.meta.url === "string" && import.meta.url.length > 0) {
      const workerUrl = new URL("./imageCompressWorker.js", import.meta.url);
      if (fs.existsSync(fileURLToPath(workerUrl))) {
        worker = new Worker(workerUrl);
      }
    }
  } catch {
    return undefined;
  }
  if (worker === undefined) return undefined;
  worker.unref();
  worker.on("message", (msg: WorkerResponse) => {
    const job = pendingJobs.get(msg.id);
    if (job === undefined) return;
    pendingJobs.delete(msg.id);
    if (msg.result !== undefined) {
      job.resolve(msg.result);
    } else {
      job.reject(new Error(msg.error ?? "Image compression worker failed."));
    }
    scheduleWorkerIdleShutdown();
  });
  worker.on("error", (error) => {
    if (sharedWorker === worker) {
      sharedWorker = undefined;
      clearWorkerIdleTimer();
    }
    failPendingForWorker(worker, error instanceof Error ? error : new Error(String(error)));
  });
  worker.on("exit", (code) => {
    if (sharedWorker === worker) {
      sharedWorker = undefined;
      clearWorkerIdleTimer();
    }
    failPendingForWorker(worker, new Error(`Image compression worker exited unexpectedly (code ${code}).`));
  });
  sharedWorker = worker;
  return worker;
}

export async function compressImageBufferAsync(
  buffer: Buffer,
  mimeType: string,
  options: ImageCompressOptions = {},
): Promise<CompressedImageResult> {
  const { signal, ...syncOptions } = options;
  if (signal !== undefined) throwIfAborted(signal);
  const skipped = quickSkipCheck(buffer, mimeType, syncOptions);
  if (skipped !== undefined) return skipped;

  const worker = spawnCompressionWorker();
  if (worker === undefined) {
    return await compressImageBufferInProcessAsync(buffer, mimeType, syncOptions);
  }

  clearWorkerIdleTimer();
  worker.ref();
  const id = nextJobId++;
  const payload = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const request: WorkerRequest = {
    id,
    buffer: payload,
    mimeType,
    options: {
      ...(syncOptions.maxShortEdge === undefined ? {} : { maxShortEdge: syncOptions.maxShortEdge }),
      ...(syncOptions.quality === undefined ? {} : { quality: syncOptions.quality }),
      ...(syncOptions.maxOutputBytes === undefined ? {} : { maxOutputBytes: syncOptions.maxOutputBytes }),
      ...(syncOptions.smallPngKeepBytes === undefined ? {} : { smallPngKeepBytes: syncOptions.smallPngKeepBytes }),
      ...(syncOptions.forceConvert === undefined ? {} : { forceConvert: syncOptions.forceConvert }),
    },
  };

  try {
    return await new Promise<CompressedImageResult>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        pendingJobs.delete(id);
        scheduleWorkerIdleShutdown();
        reject(abortError());
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      pendingJobs.set(id, {
        worker,
        resolve: (result) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      try {
        worker.postMessage(request);
      } catch (postError) {
        if (!settled) {
          settled = true;
          pendingJobs.delete(id);
          signal?.removeEventListener("abort", onAbort);
          scheduleWorkerIdleShutdown();
          reject(postError instanceof Error ? postError : new Error(String(postError)));
        }
      }
    });
  } catch (error) {
    if (signal?.aborted) throw abortError();
    return await compressImageBufferInProcessAsync(buffer, mimeType, syncOptions);
  }
}

export async function compressImageBase64Async(
  data: string,
  mimeType: string,
  options: Omit<ImageCompressOptions, "precomputedBase64"> = {},
): Promise<CompressedImageResult> {
  if (options.signal !== undefined) throwIfAborted(options.signal);
  const baseMime = normalizeImageBaseMime(mimeType);
  if (!isCompressibleImageMime(baseMime)) {
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const rawBytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
    return {
      mimeType,
      data,
      rawBytes,
      originalBytes: rawBytes,
      originalMimeType: mimeType,
      converted: false,
      resized: false,
      transparencyFlattened: false,
    };
  }
  const buffer = Buffer.from(data, "base64");
  return await compressImageBufferAsync(buffer, mimeType, { ...options, precomputedBase64: data });
}
