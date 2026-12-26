import * as zlib from "node:zlib";

export interface JpegMetadataSegment {
  marker: number;
  payload: Buffer;
}

export interface ExtractedMetadata {
  orientation: number;
  segments: JpegMetadataSegment[];
}

export function describeMetadataSegments(segments: readonly JpegMetadataSegment[]): string[] {
  const labels: string[] = [];
  const add = (label: string): void => {
    if (!labels.includes(label)) labels.push(label);
  };
  for (const segment of segments) {
    if (segment.marker === 0xe1) {
      if (
        segment.payload.length >= EXIF_HEADER.length &&
        segment.payload.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)
      ) {
        add("EXIF");
      } else if (
        segment.payload.length >= XMP_HEADER.length &&
        segment.payload.subarray(0, XMP_HEADER.length).equals(XMP_HEADER)
      ) {
        add("XMP");
      } else {
        add("APP1 metadata");
      }
    } else if (segment.marker === 0xe2) {
      if (
        segment.payload.length >= ICC_HEADER.length &&
        segment.payload.subarray(0, ICC_HEADER.length).equals(ICC_HEADER)
      ) {
        add("ICC color profile");
      } else {
        add("APP2 metadata");
      }
    } else if (segment.marker === 0xec) {
      add("Picture Info metadata");
    } else if (segment.marker === 0xed) {
      add("IPTC/Photoshop metadata");
    } else if (segment.marker === 0xfe) {
      add("comment");
    }
  }
  return labels;
}

const MAX_SINGLE_SEGMENT_PAYLOAD = 65_500;
const MAX_TOTAL_METADATA_BYTES = 128 * 1024;
const EXIF_HEADER = Buffer.from("Exif\0\0", "ascii");
const XMP_HEADER = Buffer.from("http://ns.adobe.com/xap/1.0/\0", "ascii");
const ICC_HEADER = Buffer.from("ICC_PROFILE\0", "ascii");

function readU16(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readU32(buf: Buffer, offset: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function writeU16(buf: Buffer, offset: number, value: number, littleEndian: boolean): void {
  if (littleEndian) buf.writeUInt16LE(value & 0xffff, offset);
  else buf.writeUInt16BE(value & 0xffff, offset);
}

function writeU32(buf: Buffer, offset: number, value: number, littleEndian: boolean): void {
  if (littleEndian) buf.writeUInt32LE(value >>> 0, offset);
  else buf.writeUInt32BE(value >>> 0, offset);
}

function parseTiffHeader(tiff: Buffer): { littleEndian: boolean; ifd0Offset: number } | undefined {
  if (tiff.length < 8) return undefined;
  const b0 = tiff[0];
  const b1 = tiff[1];
  let littleEndian: boolean;
  if (b0 === 0x49 && b1 === 0x49) littleEndian = true; // "II"
  else if (b0 === 0x4d && b1 === 0x4d) littleEndian = false; // "MM"
  else return undefined;
  if (readU16(tiff, 2, littleEndian) !== 42) return undefined;
  const ifd0Offset = readU32(tiff, 4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiff.length) return undefined;
  return { littleEndian, ifd0Offset };
}

function writeIfdTagNumber(
  tiff: Buffer,
  entryOffset: number,
  type: number,
  count: number,
  value: number,
  littleEndian: boolean,
): void {
  if (count !== 1) return;
  if (type === 3) {
    // SHORT (2 bytes stored at start of 4-byte value field)
    writeU16(tiff, entryOffset + 8, value, littleEndian);
    writeU16(tiff, entryOffset + 10, 0, littleEndian);
  } else if (type === 4) {
    // LONG (4 bytes)
    writeU32(tiff, entryOffset + 8, value, littleEndian);
  }
}

export function readTiffOrientation(tiff: Buffer): number {
  const header = parseTiffHeader(tiff);
  if (header === undefined) return 1;
  const { littleEndian, ifd0Offset } = header;
  const entryCount = readU16(tiff, ifd0Offset, littleEndian);
  for (let i = 0; i < entryCount; i++) {
    const entry = ifd0Offset + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    const tag = readU16(tiff, entry, littleEndian);
    if (tag !== 0x0112) continue;
    const type = readU16(tiff, entry + 2, littleEndian);
    const count = readU32(tiff, entry + 4, littleEndian);
    if (type === 3 && count === 1) {
      const value = readU16(tiff, entry + 8, littleEndian);
      return value >= 1 && value <= 8 ? value : 1;
    }
    return 1;
  }
  return 1;
}

export function patchTiffForReencode(
  tiff: Buffer,
  newWidth: number,
  newHeight: number,
  options: { resetOrientation?: boolean; updateDimensions?: boolean } = {},
): Buffer {
  const copy = Buffer.from(tiff);
  const header = parseTiffHeader(copy);
  if (header === undefined) return copy;
  const { littleEndian, ifd0Offset } = header;
  const resetOrientation = options.resetOrientation === true;
  const updateDimensions = options.updateDimensions === true;

  const patchIfd = (ifdOffset: number, isExifSubIfd: boolean): number | undefined => {
    if (ifdOffset < 8 || ifdOffset + 2 > copy.length) return undefined;
    const entryCount = readU16(copy, ifdOffset, littleEndian);
    let exifPointer: number | undefined;
    for (let i = 0; i < entryCount; i++) {
      const entry = ifdOffset + 2 + i * 12;
      if (entry + 12 > copy.length) break;
      const tag = readU16(copy, entry, littleEndian);
      const type = readU16(copy, entry + 2, littleEndian);
      const count = readU32(copy, entry + 4, littleEndian);
      if (!isExifSubIfd) {
        if (tag === 0x0112 && resetOrientation) {
          writeIfdTagNumber(copy, entry, type, count, 1, littleEndian);
        } else if (tag === 0x0100 && updateDimensions) {
          writeIfdTagNumber(copy, entry, type, count, newWidth, littleEndian);
        } else if (tag === 0x0101 && updateDimensions) {
          writeIfdTagNumber(copy, entry, type, count, newHeight, littleEndian);
        } else if (tag === 0x8769 && type === 4 && count === 1) {
          exifPointer = readU32(copy, entry + 8, littleEndian);
        }
      } else if (updateDimensions) {
        if (tag === 0xa002) {
          writeIfdTagNumber(copy, entry, type, count, newWidth, littleEndian);
        } else if (tag === 0xa003) {
          writeIfdTagNumber(copy, entry, type, count, newHeight, littleEndian);
        }
      }
    }
    return exifPointer;
  };

  const exifSubIfd = patchIfd(ifd0Offset, false);
  if (exifSubIfd !== undefined) {
    patchIfd(exifSubIfd, true);
  }
  return copy;
}

export function extractJpegMetadata(buffer: Buffer): ExtractedMetadata {
  const segments: JpegMetadataSegment[] = [];
  let orientation = 1;
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return { orientation, segments };
  }
  let offset = 2;
  let totalBytes = 0;
  while (offset + 1 < buffer.length) {
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) break;
    const marker = buffer[offset]!;
    offset += 1;
    if (marker === 0xda || marker === 0xd9) break; // SOS or EOI
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) break;
    const payload = buffer.subarray(offset + 2, offset + length);
    offset += length;

    // Preserve EXIF/XMP (APP1), ICC (APP2), Picture Info (APP12), IPTC/Photoshop (APP13), and COM.
    // Skip APP0 (fresh JFIF written by encoder) and APP14 (Adobe color-transform can mismatch YCbCr output).
    const keepMarker =
      marker === 0xe1 ||
      marker === 0xe2 ||
      marker === 0xec ||
      marker === 0xed ||
      marker === 0xfe;
    if (!keepMarker) continue;
    if (marker === 0xe1 && payload.length > EXIF_HEADER.length && payload.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)) {
      orientation = readTiffOrientation(payload.subarray(EXIF_HEADER.length));
    }
    if (payload.length > MAX_SINGLE_SEGMENT_PAYLOAD) continue;
    if (totalBytes + payload.length > MAX_TOTAL_METADATA_BYTES) continue;
    segments.push({ marker, payload: Buffer.from(payload) });
    totalBytes += payload.length;
  }
  return { orientation, segments };
}

export function extractPngMetadataAsJpegSegments(buffer: Buffer): ExtractedMetadata {
  const segments: JpegMetadataSegment[] = [];
  let orientation = 1;
  if (buffer.length < 16) return { orientation, segments };
  let offset = 8;
  let totalBytes = 0;

  const pushSegment = (marker: number, payload: Buffer): void => {
    if (payload.length === 0 || payload.length > MAX_SINGLE_SEGMENT_PAYLOAD) return;
    if (totalBytes + payload.length > MAX_TOTAL_METADATA_BYTES) return;
    segments.push({ marker, payload });
    totalBytes += payload.length;
  };

  while (offset + 12 <= buffer.length) {
    const chunkLen = buffer.readUInt32BE(offset);
    const chunkType = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > buffer.length) break;
    const data = buffer.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (chunkType === "IEND") break;
    if (chunkType === "eXIf") {
      orientation = readTiffOrientation(data);
      pushSegment(0xe1, Buffer.concat([EXIF_HEADER, data]));
    } else if (chunkType === "iCCP") {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 2 < data.length && data[nul + 1] === 0) {
        try {
          const inflated = zlib.inflateSync(data.subarray(nul + 2), { maxOutputLength: MAX_SINGLE_SEGMENT_PAYLOAD });
          if (inflated.length > 0 && inflated.length + ICC_HEADER.length + 2 <= MAX_SINGLE_SEGMENT_PAYLOAD) {
            pushSegment(0xe2, Buffer.concat([ICC_HEADER, Buffer.from([1, 1]), inflated]));
          }
        } catch {
          // Ignore malformed compressed ICC chunk.
        }
      }
    } else if (chunkType === "iTXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 3 <= data.length) {
        const keyword = data.subarray(0, nul).toString("latin1");
        const compressionFlag = data[nul + 1];
        const compressionMethod = data[nul + 2];
        const langEnd = data.indexOf(0, nul + 3);
        const translatedEnd = langEnd >= 0 ? data.indexOf(0, langEnd + 1) : -1;
        if (translatedEnd >= 0 && translatedEnd + 1 <= data.length) {
          let textBuf: Buffer | undefined = data.subarray(translatedEnd + 1);
          if (compressionFlag === 1) {
            if (compressionMethod !== 0) textBuf = undefined;
            else {
              try {
                textBuf = zlib.inflateSync(textBuf, { maxOutputLength: MAX_SINGLE_SEGMENT_PAYLOAD });
              } catch {
                textBuf = undefined;
              }
            }
          }
          if (textBuf !== undefined && textBuf.length > 0) {
            if (keyword === "XML:com.adobe.xmp") {
              pushSegment(0xe1, Buffer.concat([XMP_HEADER, textBuf]));
            } else if (keyword === "Comment") {
              pushSegment(0xfe, Buffer.from(textBuf));
            }
          }
        }
      }
    } else if (chunkType === "tEXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 1 < data.length) {
        const keyword = data.subarray(0, nul).toString("latin1");
        const textBuf = data.subarray(nul + 1);
        if (keyword === "XML:com.adobe.xmp") {
          pushSegment(0xe1, Buffer.concat([XMP_HEADER, textBuf]));
        } else if (keyword === "Comment") {
          pushSegment(0xfe, Buffer.from(textBuf));
        }
      }
    }
  }
  return { orientation, segments };
}

export function extractWebpMetadata(buffer: Buffer): ExtractedMetadata {
  const segments: JpegMetadataSegment[] = [];
  let orientation = 1;
  if (
    buffer.length < 16 ||
    buffer.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buffer.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return { orientation, segments };
  }
  let offset = 12;
  let totalBytes = 0;
  const pushSegment = (marker: number, payload: Buffer): void => {
    if (payload.length === 0 || payload.length > MAX_SINGLE_SEGMENT_PAYLOAD) return;
    if (totalBytes + payload.length > MAX_TOTAL_METADATA_BYTES) return;
    segments.push({ marker, payload });
    totalBytes += payload.length;
  };
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > buffer.length) break;
    const data = buffer.subarray(dataStart, dataEnd);
    offset = dataEnd + (chunkSize & 1); // RIFF chunks are padded to even byte boundaries.

    if (fourcc === "EXIF") {
      const hasHeader = data.length > EXIF_HEADER.length && data.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER);
      const tiff = hasHeader ? data.subarray(EXIF_HEADER.length) : data;
      orientation = readTiffOrientation(tiff);
      pushSegment(0xe1, hasHeader ? Buffer.from(data) : Buffer.concat([EXIF_HEADER, data]));
    } else if (fourcc === "XMP ") {
      const hasHeader = data.length > XMP_HEADER.length && data.subarray(0, XMP_HEADER.length).equals(XMP_HEADER);
      pushSegment(0xe1, hasHeader ? Buffer.from(data) : Buffer.concat([XMP_HEADER, data]));
    } else if (fourcc === "ICCP") {
      if (data.length > 0 && data.length + ICC_HEADER.length + 2 <= MAX_SINGLE_SEGMENT_PAYLOAD) {
        pushSegment(0xe2, Buffer.concat([ICC_HEADER, Buffer.from([1, 1]), data]));
      }
    }
  }
  return { orientation, segments };
}

export function prepareMetadataSegmentsForReencode(
  segments: readonly JpegMetadataSegment[],
  newWidth: number,
  newHeight: number,
  options: { resetOrientation?: boolean; updateDimensions?: boolean } = {},
): JpegMetadataSegment[] {
  return segments.map((segment) => {
    if (
      segment.marker === 0xe1 &&
      segment.payload.length > EXIF_HEADER.length &&
      segment.payload.subarray(0, EXIF_HEADER.length).equals(EXIF_HEADER)
    ) {
      const patchedTiff = patchTiffForReencode(
        segment.payload.subarray(EXIF_HEADER.length),
        newWidth,
        newHeight,
        options,
      );
      return {
        marker: segment.marker,
        payload: Buffer.concat([EXIF_HEADER, patchedTiff]),
      };
    }
    if (
      options.resetOrientation === true &&
      segment.marker === 0xe1 &&
      segment.payload.length > XMP_HEADER.length &&
      segment.payload.subarray(0, XMP_HEADER.length).equals(XMP_HEADER)
    ) {
      const xml = segment.payload.subarray(XMP_HEADER.length).toString("utf8");
      const patchedXml = xml
        .replace(/(<tiff:Orientation>)\s*[1-8]\s*(<\/tiff:Orientation>)/gu, (_m, open: string, close: string) => `${open}1${close}`)
        .replace(/(tiff:Orientation=["'])[1-8](["'])/gu, (_m, open: string, close: string) => `${open}1${close}`);
      if (patchedXml !== xml) {
        return {
          marker: segment.marker,
          payload: Buffer.concat([XMP_HEADER, Buffer.from(patchedXml, "utf8")]),
        };
      }
    }
    return segment;
  });
}

export function injectJpegMetadataSegments(
  jpegBuffer: Buffer,
  segments: readonly JpegMetadataSegment[],
): Buffer {
  if (segments.length === 0) return jpegBuffer;
  if (jpegBuffer.length < 4 || jpegBuffer[0] !== 0xff || jpegBuffer[1] !== 0xd8) {
    return jpegBuffer;
  }
  // Insert after SOI and initial JFIF APP0 segment (if present) so JFIF stays first.
  let insertOffset = 2;
  if (jpegBuffer.length >= 6 && jpegBuffer[2] === 0xff && jpegBuffer[3] === 0xe0) {
    const app0Len = jpegBuffer.readUInt16BE(4);
    if (app0Len >= 2 && 4 + app0Len <= jpegBuffer.length) {
      insertOffset = 4 + app0Len;
    }
  }
  const encodedSegments: Buffer[] = [];
  for (const segment of segments) {
    const totalLen = segment.payload.length + 2;
    if (totalLen > 0xffff) continue;
    const header = Buffer.alloc(4);
    header[0] = 0xff;
    header[1] = segment.marker & 0xff;
    header.writeUInt16BE(totalLen, 2);
    encodedSegments.push(header, segment.payload);
  }
  if (encodedSegments.length === 0) return jpegBuffer;
  return Buffer.concat([
    jpegBuffer.subarray(0, insertOffset),
    ...encodedSegments,
    jpegBuffer.subarray(insertOffset),
  ]);
}

export function applyExifOrientation(
  rgba: Uint8Array,
  width: number,
  height: number,
  orientation: number,
): { data: Uint8Array; width: number; height: number } {
  if (orientation <= 1 || orientation > 8) {
    return { data: rgba, width, height };
  }
  const swapAxes = orientation >= 5 && orientation <= 8;
  const dstW = swapAxes ? height : width;
  const dstH = swapAxes ? width : height;
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let dx: number;
      let dy: number;
      switch (orientation) {
        case 2: // flip horizontal
          dx = width - 1 - x;
          dy = y;
          break;
        case 3: // rotate 180
          dx = width - 1 - x;
          dy = height - 1 - y;
          break;
        case 4: // flip vertical
          dx = x;
          dy = height - 1 - y;
          break;
        case 5: // transpose
          dx = y;
          dy = x;
          break;
        case 6: // rotate 90 CW
          dx = height - 1 - y;
          dy = x;
          break;
        case 7: // transverse
          dx = height - 1 - y;
          dy = width - 1 - x;
          break;
        case 8: // rotate 270 CW (90 CCW)
          dx = y;
          dy = width - 1 - x;
          break;
        default:
          dx = x;
          dy = y;
          break;
      }
      const srcIdx = (y * width + x) * 4;
      const dstIdx = (dy * dstW + dx) * 4;
      out[dstIdx] = rgba[srcIdx]!;
      out[dstIdx + 1] = rgba[srcIdx + 1]!;
      out[dstIdx + 2] = rgba[srcIdx + 2]!;
      out[dstIdx + 3] = rgba[srcIdx + 3]!;
    }
  }
  return { data: out, width: dstW, height: dstH };
}
