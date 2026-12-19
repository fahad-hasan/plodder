import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { decodePng, encodePng, thumbPng } from "../../dashboard/thumbs";

// Low-resolution thumbnails for the screenshot gallery (plan 2026-12-19-screenshot-gallery-and-tool): a phone on the
// tailnet should not pull 50 full-size PNGs to show a grid. Pure TypeScript, no image library on the PC.
const solid = (w: number, h: number, rgba: number[]) => { const px = new Uint8Array(w * h * 4); for (let i = 0; i < w * h; i++) px.set(rgba, i * 4); return px; };

describe("thumbnails", () => {
  test("a PNG we write reads back the same", () => {
    const px = solid(7, 5, [10, 200, 30, 255]); px.set([255, 0, 0, 255], 4 * (2 * 7 + 3));
    const d = decodePng(encodePng(7, 5, px))!;
    expect([d.width, d.height]).toEqual([7, 5]);
    expect([...d.rgba.slice(0, 4)]).toEqual([10, 200, 30, 255]);
    expect([...d.rgba.slice(4 * (2 * 7 + 3), 4 * (2 * 7 + 3) + 4)]).toEqual([255, 0, 0, 255]);
  });
  test("a large picture shrinks to the width asked, keeping its shape and colour", () => {
    const big = encodePng(1280, 800, solid(1280, 800, [40, 120, 220, 255]));
    const t = thumbPng(big, 320)!;
    const d = decodePng(t)!;
    expect([d.width, d.height]).toEqual([320, 200]);
    expect([...d.rgba.slice(0, 4)]).toEqual([40, 120, 220, 255]);
    expect(t.length).toBeLessThan(big.length);
  });
  test("a picture already small enough is not enlarged", () => {
    const d = decodePng(thumbPng(encodePng(100, 60, solid(100, 60, [1, 2, 3, 255])), 320)!)!;
    expect([d.width, d.height]).toEqual([100, 60]);
  });
  test("averages pixels instead of skipping them (a checkerboard turns grey)", () => {
    const px = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) px.set((x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255], 4 * (y * 64 + x));
    const d = decodePng(thumbPng(encodePng(64, 64, px), 8)!)!;
    expect(Math.abs(d.rgba[0] - 128)).toBeLessThan(3);
  });
  test("reads every row filter (none, sub, up, average, paeth), as browser screenshots use them", () => {
    const w = 6, h = 5, bpp = 3, raw: number[][] = [];
    for (let y = 0; y < h; y++) { const r: number[] = []; for (let x = 0; x < w * bpp; x++) r.push((x * 37 + y * 91 + x * y * 13) & 255); raw.push(r); }
    const paeth = (a: number, b: number, c: number) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
    const rows: number[] = [];
    raw.forEach((r, y) => {
      const f = y % 5; rows.push(f);
      r.forEach((v, x) => {
        const left = x >= bpp ? r[x - bpp] : 0, up = y ? raw[y - 1][x] : 0, ul = y && x >= bpp ? raw[y - 1][x - bpp] : 0;
        const pred = [0, left, up, (left + up) >> 1, paeth(left, up, ul)][f];
        rows.push((v - pred) & 255);
      });
    });
    const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(Bun.hash.crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.from(rows))), chunk("IEND", Buffer.alloc(0))]);
    const d = decodePng(png)!;
    expect([d.width, d.height]).toEqual([w, h]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) expect([...d.rgba.slice(4 * (y * w + x), 4 * (y * w + x) + 3)]).toEqual(raw[y].slice(x * 3, x * 3 + 3));
  });
  test("not a PNG, or a kind it does not read: null, and the caller serves the original", () => {
    expect(thumbPng(Buffer.from("GIF89a...."), 320)).toBeNull();
    expect(thumbPng(Buffer.alloc(0), 320)).toBeNull();
  });
});
