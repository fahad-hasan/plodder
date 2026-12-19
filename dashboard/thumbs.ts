// Low-resolution thumbnails for the screenshot gallery (plan 2026-12-19-screenshot-gallery-and-tool): a phone on the
// tailnet should not pull dozens of full-size PNGs to show a grid. No image library on the PC, so this reads and writes
// plain PNG itself: 8-bit, not interlaced (what browsers write for screenshots). Anything else gives null and the
// caller serves the original.
import { deflateSync, inflateSync } from "node:zlib";

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** RGBA pixels of a PNG, or null when it is not one this reads. */
export function decodePng(buf: Uint8Array): { width: number; height: number; rgba: Uint8Array } | null {
  try {
    if (buf.length < 8 || SIG.some((b, i) => buf[i] !== b)) return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let w = 0, h = 0, depth = 0, ctype = -1, interlace = 0, palette: Uint8Array | null = null;
    const idat: Uint8Array[] = [];
    for (let o = 8; o + 8 <= buf.length;) {
      const len = dv.getUint32(o), type = String.fromCharCode(buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]);
      const data = buf.subarray(o + 8, o + 8 + len);
      if (type === "IHDR") { w = dv.getUint32(o + 8); h = dv.getUint32(o + 12); depth = data[8]; ctype = data[9]; interlace = data[12]; }
      else if (type === "PLTE") palette = data;
      else if (type === "IDAT") idat.push(data);
      else if (type === "IEND") break;
      o += 12 + len;
    }
    const ch = CHANNELS[ctype];
    if (!w || !h || depth !== 8 || !ch || interlace !== 0 || (ctype === 3 && !palette) || w * h > 40_000_000) return null;
    const raw = inflateSync(Buffer.concat(idat));
    const stride = w * ch;
    if (raw.length < h * (stride + 1)) return null;
    const px = new Uint8Array(h * stride);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride, prev = dst - stride;
      for (let x = 0; x < stride; x++) {
        const a = x >= ch ? px[dst + x - ch] : 0, b = y ? px[prev + x] : 0, c = y && x >= ch ? px[prev + x - ch] : 0;
        let p = 0;
        if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
        else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        else if (f !== 0) return null;
        px[dst + x] = (raw[src + x] + p) & 255;
      }
    }
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const s = i * ch, d = i * 4;
      if (ctype === 6) { rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2]; rgba[d + 3] = px[s + 3]; }
      else if (ctype === 2) { rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2]; rgba[d + 3] = 255; }
      else if (ctype === 3) { const k = px[s] * 3; rgba[d] = palette![k] ?? 0; rgba[d + 1] = palette![k + 1] ?? 0; rgba[d + 2] = palette![k + 2] ?? 0; rgba[d + 3] = 255; }
      else { rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s]; rgba[d + 3] = ctype === 4 ? px[s + 1] : 255; }
    }
    return { width: w, height: h, rgba };
  } catch { return null; }
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b: Uint8Array): number { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4, "ascii"); Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** An RGBA PNG (8-bit, filter 0 on every row). */
export function encodePng(w: number, h: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) Buffer.from(rgba.subarray(y * w * 4, (y + 1) * w * 4)).copy(rows, y * (w * 4 + 1) + 1);
  return Buffer.concat([Buffer.from(SIG), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows, { level: 6 })), chunk("IEND", new Uint8Array(0))]);
}

/** A copy at most `width` pixels wide and high (never enlarged), each pixel the average of the area it covers; null when the
 *  file is not a PNG this reads. */
export function thumbPng(buf: Uint8Array, width: number): Buffer | null {
  const d = decodePng(buf);
  if (!d) return null;
  // Fits a width x width box, so a very tall capture stays small too.
  const k = Math.min(1, width / d.width, width / d.height);
  const tw = Math.max(1, Math.round(d.width * k)), th = Math.max(1, Math.round(d.height * k));
  const out = new Uint8Array(tw * th * 4);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * d.height) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * d.height) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * d.width) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * d.width) / tw));
      let r = 0, g = 0, b = 0, a = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = 4 * (y * d.width + x); r += d.rgba[i]; g += d.rgba[i + 1]; b += d.rgba[i + 2]; a += d.rgba[i + 3]; }
      const n = (y1 - y0) * (x1 - x0), o = 4 * (ty * tw + tx);
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
    }
  }
  return encodePng(tw, th, out);
}
