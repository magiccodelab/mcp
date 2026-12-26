/**
 * Zero-dependency streaming PNG inspection, cropping, and vertical stitching built
 * solely on `node:zlib`.
 *
 * Designed for ultra-tall full-page & element screenshots (>8,192–16,384 physical px):
 * - Supports all 5 PNG scanline filters (0: None, 1: Sub, 2: Up, 3: Average, 4: Paeth)
 * - Supports Grayscale (0), RGB (2), Grayscale+Alpha (4), and RGBA (6) at 8- or 16-bit depth
 * - Enforces a 256 MP pixel safety cap (`MAX_STITCH_PIXELS`) to prevent OOM
 * - Reuses unfiltered/filtered rows efficiently and compresses with `deflateSync({ level: 3 })`
 */
import { promisify } from "node:util";
import { deflate, inflate } from "node:zlib";

const inflateAsync = promisify(inflate);
const deflateAsync = promisify(deflate);

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Default total pixel safety cap for stitched images (256 megapixels) */
export const MAX_STITCH_PIXELS = 256_000_000;
/** Default raw scanline memory cap for stitched images (256 MiB) to prevent daemon OOM */
export const MAX_STITCH_BYTES = 256 * 1024 * 1024;

const YIELD_ROW_INTERVAL = 1_024;
const MAX_CONCURRENT_PNG_OPS = 3;

let pngActiveOps = 0;
const pngWaiters: Array<() => void> = [];

async function withPngSlot<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  if (pngActiveOps >= MAX_CONCURRENT_PNG_OPS) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = pngWaiters.indexOf(onReady);
        if (idx !== -1) pngWaiters.splice(idx, 1);
        reject(new Error("PNG processing aborted"));
      };
      const onReady = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pngWaiters.push(onReady);
    });
    throwIfAborted(signal);
  }
  pngActiveOps++;
  try {
    return await fn();
  } finally {
    pngActiveOps--;
    const next = pngWaiters.shift();
    if (next) next();
  }
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("PNG processing aborted");
  }
}

export type PngInfo = {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
  channels: number;
  bytesPerPixel: number;
  stride: number;
};

export type CropRect = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
};

export type StackPngOptions = {
  maxPixels?: number;
  maxBytes?: number;
  signal?: AbortSignal;
};

export type CropPngOptions = {
  signal?: AbortSignal;
};

export type ImageSize = {
  width: number;
  height: number;
  format: "png" | "jpeg" | "webp";
};

const COLOR_TYPE_CHANNELS: Record<number, number> = {
  0: 1, // Grayscale
  2: 3, // Truecolor (RGB)
  3: 1, // Indexed-color (palette)
  4: 2, // Grayscale with alpha
  6: 4, // Truecolor with alpha (RGBA)
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  const crc = crc32(chunk, 4, 8 + data.length);
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

function makeIhdr(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
): Buffer {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0; // Deflate compression
  ihdr[11] = 0; // Adaptive filtering
  ihdr[12] = 0; // No interlacing
  return makeChunk("IHDR", ihdr);
}

const IEND_CHUNK = makeChunk("IEND", Buffer.alloc(0));

/** Parses PNG signature and IHDR metadata without inflating IDAT data. */
export function readPngInfo(buf: Buffer): PngInfo {
  if (
    buf.length < 33 ||
    buf.subarray(0, 8).compare(PNG_SIGNATURE) !== 0 ||
    buf.readUInt32BE(8) !== 13 ||
    buf.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new Error("Invalid PNG buffer: missing signature or IHDR chunk");
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24]!;
  const colorType = buf[25]!;
  const compression = buf[26]!;
  const filter = buf[27]!;
  const interlace = buf[28]!;
  if (width === 0 || height === 0) {
    throw new Error(`Invalid PNG dimensions: ${width}×${height}`);
  }
  const channels = COLOR_TYPE_CHANNELS[colorType];
  if (channels === undefined) {
    throw new Error(`Unsupported PNG colorType: ${colorType}`);
  }
  if (![1, 2, 4, 8, 16].includes(bitDepth)) {
    throw new Error(`Unsupported PNG bitDepth: ${bitDepth}`);
  }
  const bytesPerPixel = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  return {
    width,
    height,
    bitDepth,
    colorType,
    compression,
    filter,
    interlace,
    channels,
    bytesPerPixel,
    stride,
  };
}

function assertEditablePng(info: PngInfo): void {
  if (info.compression !== 0 || info.filter !== 0) {
    throw new Error(
      `Unsupported PNG compression/filter method: ${info.compression}/${info.filter}`,
    );
  }
  if (info.interlace !== 0) {
    throw new Error("Interlaced PNG images are not supported for stitching");
  }
  if (
    info.colorType !== 0 &&
    info.colorType !== 2 &&
    info.colorType !== 4 &&
    info.colorType !== 6
  ) {
    throw new Error(
      `Unsupported PNG colorType ${info.colorType} (expected grayscale, RGB, or RGBA)`,
    );
  }
  if (info.bitDepth !== 8 && info.bitDepth !== 16) {
    throw new Error(
      `Unsupported PNG bitDepth ${info.bitDepth} (expected 8 or 16)`,
    );
  }
}

function extractIdat(buf: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk ${type} at offset ${offset}`);
    }
    if (type === "IDAT") {
      chunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!chunks.length) {
    throw new Error("Invalid PNG buffer: missing IDAT chunk");
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}

async function inflateIdat(buf: Buffer, info: PngInfo): Promise<Buffer> {
  const idat = extractIdat(buf);
  const inflated = await inflateAsync(idat);
  const expected = info.height * (1 + info.stride);
  if (inflated.length < expected) {
    throw new Error(
      `Corrupted PNG IDAT: expected at least ${expected} scanline bytes, got ${inflated.length}`,
    );
  }
  return inflated;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanline(
  filterType: number,
  src: Uint8Array,
  srcOffset: number,
  prev: Uint8Array,
  dst: Uint8Array,
  dstOffset: number,
  stride: number,
  bpp: number,
): void {
  switch (filterType) {
    case 0: // None
      for (let i = 0; i < stride; i++) {
        dst[dstOffset + i] = src[srcOffset + i]!;
      }
      break;
    case 1: // Sub
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? dst[dstOffset + i - bpp]! : 0;
        dst[dstOffset + i] = (src[srcOffset + i]! + left) & 0xff;
      }
      break;
    case 2: // Up
      for (let i = 0; i < stride; i++) {
        dst[dstOffset + i] = (src[srcOffset + i]! + prev[i]!) & 0xff;
      }
      break;
    case 3: // Average
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? dst[dstOffset + i - bpp]! : 0;
        const up = prev[i]!;
        dst[dstOffset + i] = (src[srcOffset + i]! + ((left + up) >> 1)) & 0xff;
      }
      break;
    case 4: // Paeth
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? dst[dstOffset + i - bpp]! : 0;
        const b = prev[i]!;
        const c = i >= bpp ? prev[i - bpp]! : 0;
        dst[dstOffset + i] =
          (src[srcOffset + i]! + paethPredictor(a, b, c)) & 0xff;
      }
      break;
    default:
      throw new Error(`Unsupported PNG filter type: ${filterType}`);
  }
}

function filterScanline(
  filterType: 0 | 1 | 2 | 3 | 4,
  row: Uint8Array,
  rowOffset: number,
  prev: Uint8Array,
  dst: Uint8Array,
  dstOffset: number,
  stride: number,
  bpp: number,
): void {
  dst[dstOffset] = filterType;
  const out = dstOffset + 1;
  switch (filterType) {
    case 0:
      for (let i = 0; i < stride; i++) {
        dst[out + i] = row[rowOffset + i]!;
      }
      break;
    case 1:
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? row[rowOffset + i - bpp]! : 0;
        dst[out + i] = (row[rowOffset + i]! - left) & 0xff;
      }
      break;
    case 2:
      for (let i = 0; i < stride; i++) {
        dst[out + i] = (row[rowOffset + i]! - prev[i]!) & 0xff;
      }
      break;
    case 3:
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? row[rowOffset + i - bpp]! : 0;
        const up = prev[i]!;
        dst[out + i] = (row[rowOffset + i]! - ((left + up) >> 1)) & 0xff;
      }
      break;
    case 4:
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[rowOffset + i - bpp]! : 0;
        const b = prev[i]!;
        const c = i >= bpp ? prev[i - bpp]! : 0;
        dst[out + i] = (row[rowOffset + i]! - paethPredictor(a, b, c)) & 0xff;
      }
      break;
  }
}

function assertValidFilterBytes(
  inflated: Buffer,
  startRow: number,
  rowCount: number,
  rowBytes: number,
): void {
  for (let r = startRow; r < startRow + rowCount; r++) {
    const filter = inflated[r * rowBytes]!;
    if (filter > 4) {
      throw new Error(`Unsupported PNG filter type ${filter} on row ${r}`);
    }
  }
}

async function packPng(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  filteredScanlines: Buffer,
  level = 3,
): Promise<Buffer> {
  const compressed = await deflateAsync(filteredScanlines, { level });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeIhdr(width, height, bitDepth, colorType),
    makeChunk("IDAT", compressed),
    IEND_CHUNK,
  ]);
}

/** Decodes a non-interlaced PNG buffer into its raw row-major pixel buffer. */
export async function decodePng(
  buf: Buffer,
  signal?: AbortSignal,
): Promise<{ info: PngInfo; pixels: Buffer }> {
  throwIfAborted(signal);
  const info = readPngInfo(buf);
  assertEditablePng(info);
  const inflated = await inflateIdat(buf, info);
  throwIfAborted(signal);
  const { height, stride, bytesPerPixel } = info;
  const rowBytes = 1 + stride;
  const pixels = Buffer.allocUnsafe(height * stride);
  const zeroRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    if (y > 0 && y % YIELD_ROW_INTERVAL === 0) {
      throwIfAborted(signal);
      await yieldEventLoop();
    }
    const srcOffset = y * rowBytes;
    const prev =
      y === 0 ? zeroRow : pixels.subarray((y - 1) * stride, y * stride);
    unfilterScanline(
      inflated[srcOffset]!,
      inflated,
      srcOffset + 1,
      prev,
      pixels,
      y * stride,
      stride,
      bytesPerPixel,
    );
  }
  return { info, pixels };
}

/** Encodes raw row-major pixels into a valid PNG buffer using the requested filter and deflate level. */
export async function encodePng(
  pixels: Uint8Array,
  width: number,
  height: number,
  options: {
    colorType?: 0 | 2 | 4 | 6;
    bitDepth?: 8 | 16;
    filterType?: 0 | 1 | 2 | 3 | 4;
    level?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Buffer> {
  throwIfAborted(options.signal);
  const colorType = options.colorType ?? 6;
  const bitDepth = options.bitDepth ?? 8;
  const filterType = options.filterType ?? 1;
  const level = options.level ?? 3;
  const channels = COLOR_TYPE_CHANNELS[colorType];
  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0
  ) {
    throw new RangeError(`Invalid PNG dimensions: ${width}×${height}`);
  }
  const bpp = (channels * bitDepth) / 8;
  const stride = width * bpp;
  if (pixels.length < height * stride) {
    throw new RangeError(
      `Pixel buffer too small: expected ${height * stride} bytes, got ${pixels.length}`,
    );
  }
  const rowBytes = 1 + stride;
  const raw = Buffer.allocUnsafe(height * rowBytes);
  const zeroRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    if (y > 0 && y % YIELD_ROW_INTERVAL === 0) {
      throwIfAborted(options.signal);
      await yieldEventLoop();
    }
    const prev =
      y === 0 ? zeroRow : pixels.subarray((y - 1) * stride, y * stride);
    filterScanline(
      filterType,
      pixels,
      y * stride,
      prev,
      raw,
      y * rowBytes,
      stride,
      bpp,
    );
  }
  throwIfAborted(options.signal);
  return await packPng(width, height, bitDepth, colorType, raw, level);
}

/**
 * Precisely crops a PNG buffer to `{ x, y, width, height }` in physical pixels.
 *
 * Uses asynchronous zlib inflate/deflate and periodic event-loop yields so large
 * images never starve WebSocket heartbeats on the Node daemon event loop.
 */
export async function cropPng(
  buf: Buffer,
  rect: CropRect,
  options: CropPngOptions = {},
): Promise<Buffer> {
  return withPngSlot(options.signal, async () => {
    throwIfAborted(options.signal);
    const info = readPngInfo(buf);
    assertEditablePng(info);

    const x = rect.x ?? 0;
    const y = rect.y ?? 0;
    const width = rect.width ?? info.width - x;
    const height = rect.height ?? info.height - y;

    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      x < 0 ||
      y < 0 ||
      width <= 0 ||
      height <= 0 ||
      x + width > info.width ||
      y + height > info.height
    ) {
      throw new RangeError(
        `Crop rect (${x}, ${y}, ${width}×${height}) is out of bounds for ${info.width}×${info.height} PNG`,
      );
    }

    if (x === 0 && y === 0 && width === info.width && height === info.height) {
      return Buffer.from(buf);
    }

    const inflated = await inflateIdat(buf, info);
    throwIfAborted(options.signal);
    const { stride, bytesPerPixel: bpp, bitDepth, colorType } = info;
    const srcRowBytes = 1 + stride;

    // Fast vertical-only crop path (e.g. trimming top overlap rows on the final tile)
    if (x === 0 && width === info.width) {
      let prev = new Uint8Array(stride);
      let curr = new Uint8Array(stride);
      for (let r = 0; r <= y; r++) {
        if (r > 0 && r % YIELD_ROW_INTERVAL === 0) {
          throwIfAborted(options.signal);
          await yieldEventLoop();
        }
        const srcOffset = r * srcRowBytes;
        unfilterScanline(
          inflated[srcOffset]!,
          inflated,
          srcOffset + 1,
          prev,
          curr,
          0,
          stride,
          bpp,
        );
        if (r < y) {
          const tmp = prev;
          prev = curr;
          curr = tmp;
        }
      }

      if (height > 1) {
        assertValidFilterBytes(inflated, y + 1, height - 1, srcRowBytes);
      }

      const outRaw = Buffer.allocUnsafe(height * srcRowBytes);
      // Emit the cropped first row with None filter (0) so it has no dependency on row y-1
      outRaw[0] = 0;
      outRaw.set(curr, 1);
      if (height > 1) {
        inflated.copy(
          outRaw,
          srcRowBytes,
          (y + 1) * srcRowBytes,
          (y + height) * srcRowBytes,
        );
      }
      throwIfAborted(options.signal);
      return await packPng(width, height, bitDepth, colorType, outRaw, 3);
    }

    // General horizontal + vertical crop
    const outStride = width * bpp;
    const outRowBytes = 1 + outStride;
    const outRaw = Buffer.allocUnsafe(height * outRowBytes);
    const xByteStart = x * bpp;
    let prev = new Uint8Array(stride);
    let curr = new Uint8Array(stride);
    const zeroOut = new Uint8Array(outStride);

    for (let r = 0; r < y + height; r++) {
      if (r > 0 && r % YIELD_ROW_INTERVAL === 0) {
        throwIfAborted(options.signal);
        await yieldEventLoop();
      }
      const srcOffset = r * srcRowBytes;
      unfilterScanline(
        inflated[srcOffset]!,
        inflated,
        srcOffset + 1,
        prev,
        curr,
        0,
        stride,
        bpp,
      );
      if (r >= y) {
        filterScanline(
          1, // Sub filter: compact lossless encoding without vertical dependency
          curr,
          xByteStart,
          zeroOut,
          outRaw,
          (r - y) * outRowBytes,
          outStride,
          bpp,
        );
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }

    throwIfAborted(options.signal);
    return await packPng(width, height, bitDepth, colorType, outRaw, 3);
  });
}

/**
 * Vertically stacks PNG tiles into a single lossless PNG buffer.
 *
 * Inflates one tile at a time asynchronously with event-loop yields so peak memory
 * stays bounded and daemon WebSocket heartbeats remain responsive, then compresses
 * asynchronously with `zlib.deflate({ level: 3 })`.
 */
export async function stackPngs(
  tiles: Buffer[],
  options: StackPngOptions = {},
): Promise<Buffer> {
  return withPngSlot(options.signal, async () => {
    throwIfAborted(options.signal);
    if (!tiles.length) {
      throw new Error("stackPngs requires at least one PNG tile");
    }
    const maxPixels = options.maxPixels ?? MAX_STITCH_PIXELS;
    if (!Number.isFinite(maxPixels) || maxPixels <= 0) {
      throw new RangeError(`Invalid maxPixels limit: ${maxPixels}`);
    }
    const maxBytes = options.maxBytes ?? MAX_STITCH_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new RangeError(`Invalid maxBytes limit: ${maxBytes}`);
    }

    const infos = tiles.map((tile) => {
      const info = readPngInfo(tile);
      assertEditablePng(info);
      return info;
    });

    const first = infos[0]!;
    let totalHeight = 0;
    for (let i = 0; i < infos.length; i++) {
      const info = infos[i]!;
      if (
        info.width !== first.width ||
        info.bitDepth !== first.bitDepth ||
        info.colorType !== first.colorType
      ) {
        throw new Error(
          `Tile ${i} mismatch: expected ${first.width}px depth=${first.bitDepth} colorType=${first.colorType}, got ${info.width}px depth=${info.bitDepth} colorType=${info.colorType}`,
        );
      }
      totalHeight += info.height;
    }

    const totalPixels = first.width * totalHeight;
    if (totalPixels > maxPixels) {
      throw new Error(
        `Stitched PNG exceeds safety limit: ${first.width}×${totalHeight} (${totalPixels.toLocaleString("en-US")} px > ${maxPixels.toLocaleString("en-US")} px limit)`,
      );
    }

    const { width, stride, bytesPerPixel: bpp, bitDepth, colorType } = first;
    const rowBytes = 1 + stride;
    const totalRawBytes = totalHeight * rowBytes;
    if (totalRawBytes > maxBytes) {
      throw new Error(
        `Stitched PNG exceeds memory limit: ${Math.round(totalRawBytes / (1024 * 1024))} MiB > ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
      );
    }

    if (tiles.length === 1) {
      // Still validate IDAT integrity for single-tile input
      extractIdat(tiles[0]!);
      return Buffer.from(tiles[0]!);
    }

    const outRaw = Buffer.allocUnsafe(totalRawBytes);
    const zeroRow = new Uint8Array(stride);
    let outOffset = 0;

    for (let i = 0; i < tiles.length; i++) {
      throwIfAborted(options.signal);
      const info = infos[i]!;
      const inflated = await inflateIdat(tiles[i]!, info);
      throwIfAborted(options.signal);
      assertValidFilterBytes(inflated, 0, info.height, rowBytes);

      // Row 0 of each tile was originally filtered against an all-zero previous row.
      // Reconstructing it and emitting filter 0 (None) breaks cross-tile dependencies
      // while keeping rows 1..H-1 byte-identical and mathematically exact.
      outRaw[outOffset] = 0;
      unfilterScanline(
        inflated[0]!,
        inflated,
        1,
        zeroRow,
        outRaw,
        outOffset + 1,
        stride,
        bpp,
      );
      outOffset += rowBytes;

      if (info.height > 1) {
        const restBytes = (info.height - 1) * rowBytes;
        inflated.copy(outRaw, outOffset, rowBytes, info.height * rowBytes);
        outOffset += restBytes;
      }

      if (i + 1 < tiles.length) {
        await yieldEventLoop();
      }
    }

    throwIfAborted(options.signal);
    return await packPng(width, totalHeight, bitDepth, colorType, outRaw, 3);
  });
}

/** Reads physical pixel dimensions from a PNG, JPEG, or WebP buffer. */
export function readImageSize(buf: Buffer): ImageSize | null {
  if (buf.length >= 24 && buf.subarray(0, 8).compare(PNG_SIGNATURE) === 0) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      format: "png",
    };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 <= buf.length) {
      if (buf[i] !== 0xff) return null;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) return null;
      const marker = buf[i]!;
      i++;
      if (marker === 0xd9 || marker === 0xda) break;
      if (i + 2 > buf.length) return null;
      const length = buf.readUInt16BE(i);
      if (length < 2 || i + length > buf.length) return null;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && i + 7 <= buf.length) {
        return {
          height: buf.readUInt16BE(i + 3),
          width: buf.readUInt16BE(i + 5),
          format: "jpeg",
        };
      }
      i += length;
    }
    return null;
  }
  if (
    buf.length >= 25 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width, height, format: "webp" };
    }
    if (
      chunk === "VP8 " &&
      buf.length >= 30 &&
      buf[23] === 0x9d &&
      buf[24] === 0x01 &&
      buf[25] === 0x2a
    ) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
        format: "webp",
      };
    }
    if (chunk === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
        format: "webp",
      };
    }
  }
  return null;
}
