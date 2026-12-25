import { describe, expect, it } from "vitest";

import {
  cropPng,
  decodePng,
  encodePng,
  MAX_STITCH_BYTES,
  MAX_STITCH_PIXELS,
  readImageSize,
  readPngInfo,
  stackPngs,
} from "@/commands/png-stitch";

/** Builds a deterministic gradient/checker pixel buffer for exact pixel verification. */
function makePattern(
  width: number,
  height: number,
  channels: number,
  seed = 0,
): Buffer {
  const buf = Buffer.allocUnsafe(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base = (y * width + x) * channels;
      for (let c = 0; c < channels; c++) {
        buf[base + c] =
          (x * 7 + y * 13 + c * 53 + seed * 29 + ((x ^ y) & 0x1f)) & 0xff;
      }
    }
  }
  return buf;
}

describe("png-stitch", () => {
  it("parses PNG IHDR info for Grayscale, RGB, Grayscale+Alpha, and RGBA", async () => {
    const cases: Array<{ colorType: 0 | 2 | 4 | 6; channels: number }> = [
      { colorType: 0, channels: 1 },
      { colorType: 2, channels: 3 },
      { colorType: 4, channels: 2 },
      { colorType: 6, channels: 4 },
    ];
    for (const { colorType, channels } of cases) {
      const pixels = makePattern(11, 7, channels, colorType);
      const png = await encodePng(pixels, 11, 7, { colorType, filterType: 4 });
      const info = readPngInfo(png);
      expect(info.width).toBe(11);
      expect(info.height).toBe(7);
      expect(info.bitDepth).toBe(8);
      expect(info.colorType).toBe(colorType);
      expect(info.channels).toBe(channels);
      expect(info.bytesPerPixel).toBe(channels);
      expect(readImageSize(png)).toEqual({
        width: 11,
        height: 7,
        format: "png",
      });
    }
  });

  it("round-trips all 5 PNG filter types (0..4) bit-for-bit across RGB, RGBA, and Grayscale", async () => {
    const filters = [0, 1, 2, 3, 4] as const;
    const colorTypes: Array<{ colorType: 0 | 2 | 6; channels: number }> = [
      { colorType: 0, channels: 1 },
      { colorType: 2, channels: 3 },
      { colorType: 6, channels: 4 },
    ];
    for (const { colorType, channels } of colorTypes) {
      const expected = makePattern(19, 13, channels, colorType);
      for (const filterType of filters) {
        const png = await encodePng(expected, 19, 13, {
          colorType,
          filterType,
        });
        const decoded = await decodePng(png);
        expect(decoded.info.width).toBe(19);
        expect(decoded.info.height).toBe(13);
        expect(decoded.pixels.equals(expected)).toBe(true);
      }
    }
  });

  it("crops top overlap rows vertically with exact pixel fidelity across all 5 filters", async () => {
    const width = 24;
    const height = 20;
    const expected = makePattern(width, height, 4, 3);
    const cropY = 7;
    const cropH = 11;
    const expectedSlice = expected.subarray(
      cropY * width * 4,
      (cropY + cropH) * width * 4,
    );

    for (const filterType of [0, 1, 2, 3, 4] as const) {
      const png = await encodePng(expected, width, height, {
        colorType: 6,
        filterType,
      });
      const cropped = await cropPng(png, { y: cropY, height: cropH });
      const decoded = await decodePng(cropped);
      expect(decoded.info.width).toBe(width);
      expect(decoded.info.height).toBe(cropH);
      expect(decoded.pixels.equals(expectedSlice)).toBe(true);
    }
  });

  it("crops arbitrary horizontal and vertical sub-rectangles accurately", async () => {
    const width = 32;
    const height = 24;
    const channels = 3;
    const full = makePattern(width, height, channels, 9);
    const png = await encodePng(full, width, height, {
      colorType: 2,
      filterType: 4,
    });

    const x = 5;
    const y = 4;
    const cw = 17;
    const ch = 13;
    const cropped = await cropPng(png, { x, y, width: cw, height: ch });
    const decoded = await decodePng(cropped);
    expect(decoded.info.width).toBe(cw);
    expect(decoded.info.height).toBe(ch);

    for (let row = 0; row < ch; row++) {
      const gotRow = decoded.pixels.subarray(
        row * cw * channels,
        (row + 1) * cw * channels,
      );
      const wantRow = full.subarray(
        ((y + row) * width + x) * channels,
        ((y + row) * width + x + cw) * channels,
      );
      expect(gotRow.equals(wantRow)).toBe(true);
    }
  });

  it("stacks multiple tiles with mixed PNG filters and overlapping final tile trim", async () => {
    const width = 40;
    const totalHeight = 95;
    const channels = 4;
    const full = makePattern(width, totalHeight, channels, 17);

    // Simulate 3 viewport tiles of height 40 with a 25px overlap on the last tile:
    // Tile 0: rows [0..40)   filter=4 (Paeth)
    // Tile 1: rows [40..80)  filter=2 (Up)
    // Tile 2: rows [55..95)  filter=3 (Average) -> trim top 25 overlap rows -> rows [80..95)
    const sliceRows = (y0: number, h: number) =>
      full.subarray(y0 * width * channels, (y0 + h) * width * channels);

    const tile0 = await encodePng(sliceRows(0, 40), width, 40, {
      colorType: 6,
      filterType: 4,
    });
    const tile1 = await encodePng(sliceRows(40, 40), width, 40, {
      colorType: 6,
      filterType: 2,
    });
    const rawTile2 = await encodePng(sliceRows(55, 40), width, 40, {
      colorType: 6,
      filterType: 3,
    });
    const tile2 = await cropPng(rawTile2, { y: 25, height: 15 });

    const stitched = await stackPngs([tile0, tile1, tile2]);
    const decoded = await decodePng(stitched);
    expect(decoded.info.width).toBe(width);
    expect(decoded.info.height).toBe(totalHeight);
    expect(decoded.pixels.equals(full)).toBe(true);
  });

  it("stitches tall multi-tile pages (>16,384px) asynchronously without blocking the event loop", async () => {
    // 12 tiles × 1600px = 19,200px tall (exceeds 16,384px GPU texture limit)
    const width = 16;
    const tileH = 1600;
    const tileCount = 12;
    const tiles: Buffer[] = [];
    const expectedRows: Buffer[] = [];

    for (let i = 0; i < tileCount; i++) {
      const pixels = makePattern(width, tileH, 3, i + 1);
      expectedRows.push(pixels);
      tiles.push(
        await encodePng(pixels, width, tileH, {
          colorType: 2,
          filterType: (i % 5) as 0 | 1 | 2 | 3 | 4,
        }),
      );
    }

    let ticksDuringStitch = 0;
    const stitchPromise = stackPngs(tiles);
    // Schedule an immediate callback while async stitch is running to verify event-loop responsiveness
    setImmediate(() => {
      ticksDuringStitch++;
    });

    const stitched = await stitchPromise;
    expect(ticksDuringStitch).toBeGreaterThan(0);

    const decoded = await decodePng(stitched);
    expect(decoded.info.width).toBe(width);
    expect(decoded.info.height).toBe(tileH * tileCount);
    expect(decoded.pixels.equals(Buffer.concat(expectedRows))).toBe(true);
  });

  it("rejects mismatched tile dimensions, out-of-bounds crops, pixel/memory limit overflow, and abort signals", async () => {
    const a = await encodePng(makePattern(10, 10, 4, 1), 10, 10, {
      colorType: 6,
    });
    const b = await encodePng(makePattern(12, 10, 4, 2), 12, 10, {
      colorType: 6,
    });
    const gray = await encodePng(makePattern(10, 10, 1, 3), 10, 10, {
      colorType: 0,
    });

    await expect(stackPngs([])).rejects.toThrow(/at least one/);
    await expect(stackPngs([a, b])).rejects.toThrow(/mismatch/);
    await expect(stackPngs([a, gray])).rejects.toThrow(/mismatch/);
    await expect(stackPngs([a, a], { maxPixels: 150 })).rejects.toThrow(
      /exceeds safety limit/,
    );
    await expect(stackPngs([a, a], { maxBytes: 100 })).rejects.toThrow(
      /exceeds memory limit/,
    );
    expect(MAX_STITCH_PIXELS).toBe(256_000_000);
    expect(MAX_STITCH_BYTES).toBe(256 * 1024 * 1024);

    const ac = new AbortController();
    ac.abort();
    await expect(stackPngs([a, a], { signal: ac.signal })).rejects.toThrow(
      /aborted/i,
    );
    await expect(
      cropPng(a, { x: 0, y: 0, width: 5, height: 5 }, { signal: ac.signal }),
    ).rejects.toThrow(/aborted/i);

    await expect(
      cropPng(a, { x: -1, y: 0, width: 5, height: 5 }),
    ).rejects.toThrow(/out of bounds/);
    await expect(
      cropPng(a, { x: 6, y: 0, width: 5, height: 5 }),
    ).rejects.toThrow(/out of bounds/);
    await expect(
      cropPng(a, { x: 0, y: 0, width: 0, height: 5 }),
    ).rejects.toThrow(/out of bounds/);
    expect(() => readPngInfo(Buffer.from("not a png"))).toThrow(
      /Invalid PNG buffer/,
    );
  });

  it("reads WebP VP8X/VP8L/VP8 and JPEG headers in readImageSize", () => {
    // Minimal VP8X header: 1200×900 (stored as w-1, h-1 in 24-bit LE)
    const vp8x = Buffer.alloc(30);
    vp8x.write("RIFF", 0, "ascii");
    vp8x.write("WEBP", 8, "ascii");
    vp8x.write("VP8X", 12, "ascii");
    const w = 1200 - 1;
    const h = 900 - 1;
    vp8x[24] = w & 0xff;
    vp8x[25] = (w >> 8) & 0xff;
    vp8x[26] = (w >> 16) & 0xff;
    vp8x[27] = h & 0xff;
    vp8x[28] = (h >> 8) & 0xff;
    vp8x[29] = (h >> 16) & 0xff;
    expect(readImageSize(vp8x)).toEqual({
      width: 1200,
      height: 900,
      format: "webp",
    });

    // Minimal VP8L header: 640×480
    const vp8l = Buffer.alloc(25);
    vp8l.write("RIFF", 0, "ascii");
    vp8l.write("WEBP", 8, "ascii");
    vp8l.write("VP8L", 12, "ascii");
    vp8l[20] = 0x2f;
    vp8l.writeUInt32LE(((480 - 1) << 14) | (640 - 1), 21);
    expect(readImageSize(vp8l)).toEqual({
      width: 640,
      height: 480,
      format: "webp",
    });

    // Minimal JPEG SOF0 header: 800×600
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x01,
      0x01, 0x11, 0x00, 0xff, 0xd9,
    ]);
    expect(readImageSize(jpeg)).toEqual({
      width: 800,
      height: 600,
      format: "jpeg",
    });
  });
});
