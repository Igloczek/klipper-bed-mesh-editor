/**
 * Minimal pure-JS image layer: decode JPEG/PNG to RGBA, encode PNG, and a few
 * pixel helpers. No native deps, so it works in the browser, under `bun test`
 * and inside a `bun build --compile` binary.
 */
import * as jpeg from "jpeg-js";
import { convertIndexedToRgb, decode as decodePng, encode as encodePng } from "fast-png";

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, row-major, 4 bytes per pixel. */
  data: Uint8Array;
}

export function createImage(width: number, height: number): RgbaImage {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

function isPng(b: Uint8Array) {
  return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}
function isJpeg(b: Uint8Array) {
  return b[0] === 0xff && b[1] === 0xd8;
}

/** Decode a JPEG or PNG file into RGBA, honouring the JPEG EXIF orientation tag. */
export function decodeImage(bytes: Uint8Array): RgbaImage {
  if (isJpeg(bytes)) {
    const raw = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: 200,
      maxMemoryUsageInMB: 2048,
    });
    const img = { width: raw.width, height: raw.height, data: raw.data };
    return applyExifOrientation(img, readExifOrientation(bytes));
  }
  if (isPng(bytes)) {
    const png = decodePng(bytes);
    const { width, height } = png;
    // Palette images: expand to RGB(A). Low-bit greyscale: scale to 0..255.
    const indexed = !!png.palette;
    const src = indexed ? convertIndexedToRgb(png) : png.data;
    const channels = indexed ? png.palette!.some((c) => c.length === 4) ? 4 : 3 : png.channels;
    const out = createImage(width, height);
    const n = width * height;
    const shift = !indexed && png.depth === 16 ? 8 : 0;
    const scale = !indexed && png.depth < 8 ? 255 / ((1 << png.depth) - 1) : 1;
    for (let i = 0; i < n; i++) {
      const s = i * channels;
      const o = i * 4;
      if (channels >= 3) {
        out.data[o] = src[s] >> shift;
        out.data[o + 1] = src[s + 1] >> shift;
        out.data[o + 2] = src[s + 2] >> shift;
        out.data[o + 3] = channels === 4 ? src[s + 3] >> shift : 255;
      } else {
        const g = Math.round((src[s] >> shift) * scale);
        out.data[o] = out.data[o + 1] = out.data[o + 2] = g;
        out.data[o + 3] = channels === 2 ? src[s + 1] >> shift : 255;
      }
    }
    return out;
  }
  throw new Error("Unsupported image format (expected JPEG or PNG)");
}

export function encodeImagePng(img: RgbaImage): Uint8Array {
  return encodePng({ width: img.width, height: img.height, data: img.data, channels: 4, depth: 8 });
}

/** Returns the EXIF orientation (1–8) of a JPEG, or 1 when absent. */
export function readExifOrientation(b: Uint8Array): number {
  let p = 2;
  while (p + 4 < b.length && b[p] === 0xff) {
    const marker = b[p + 1];
    const len = (b[p + 2] << 8) | b[p + 3];
    if (marker === 0xe1 && b[p + 4] === 0x45 && b[p + 5] === 0x78) {
      const t = p + 10; // TIFF header
      const le = b[t] === 0x49;
      const u16 = (o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
      const u32 = (o: number) =>
        le
          ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
          : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
      const ifd = t + u32(t + 4);
      const count = u16(ifd);
      for (let i = 0; i < count; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 10 > b.length) break;
        if (u16(e) === 0x0112) return u16(e + 8) || 1;
      }
      return 1;
    }
    if (marker === 0xda) break;
    p += 2 + len;
  }
  return 1;
}

function applyExifOrientation(img: RgbaImage, o: number): RgbaImage {
  switch (o) {
    case 2:
      return transformImage(img, 0, true);
    case 3:
      return transformImage(img, 180, false);
    case 4:
      return transformImage(img, 180, true);
    case 5:
      return transformImage(img, 90, true);
    case 6:
      return transformImage(img, 90, false);
    case 7:
      return transformImage(img, 270, true);
    case 8:
      return transformImage(img, 270, false);
    default:
      return img;
  }
}

/**
 * Rotate clockwise by a multiple of 90° and optionally mirror horizontally
 * (mirror is applied after the rotation).
 */
export function transformImage(img: RgbaImage, rotation: number, flip: boolean): RgbaImage {
  const r = (((Math.round(rotation / 90) % 4) + 4) % 4) as 0 | 1 | 2 | 3;
  if (r === 0 && !flip) return img;
  const { width: w, height: h } = img;
  const ow = r % 2 ? h : w;
  const oh = r % 2 ? w : h;
  const out = createImage(ow, oh);
  const src = new Uint32Array(img.data.buffer, img.data.byteOffset, w * h);
  const dst = new Uint32Array(out.data.buffer, out.data.byteOffset, ow * oh);
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      const xx = flip ? ow - 1 - x : x;
      let sx: number, sy: number;
      if (r === 0) [sx, sy] = [xx, y];
      else if (r === 1) [sx, sy] = [y, h - 1 - xx];
      else if (r === 2) [sx, sy] = [w - 1 - xx, h - 1 - y];
      else [sx, sy] = [w - 1 - y, xx];
      dst[y * ow + x] = src[sy * w + sx];
    }
  }
  return out;
}

/** Box-filter downscale so the longest side is at most `maxSide`. Returns the scale factor too. */
export function downscale(img: RgbaImage, maxSide: number): { image: RgbaImage; scale: number } {
  const f = Math.ceil(Math.max(img.width, img.height) / maxSide);
  if (f <= 1) return { image: img, scale: 1 };
  const w = Math.floor(img.width / f);
  const h = Math.floor(img.height / f);
  const out = createImage(w, h);
  const n = f * f;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0,
        g = 0,
        b = 0;
      for (let dy = 0; dy < f; dy++) {
        let i = ((y * f + dy) * img.width + x * f) * 4;
        for (let dx = 0; dx < f; dx++, i += 4) {
          r += img.data[i];
          g += img.data[i + 1];
          b += img.data[i + 2];
        }
      }
      const o = (y * w + x) * 4;
      out.data[o] = r / n;
      out.data[o + 1] = g / n;
      out.data[o + 2] = b / n;
      out.data[o + 3] = 255;
    }
  }
  return { image: out, scale: 1 / f };
}

/** Rec.601 luma as a Float32Array. */
export function luma(img: RgbaImage): Float32Array {
  const n = img.width * img.height;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[i] = 0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2];
  }
  return out;
}

/** Separable box blur (radius r) on a single-channel float image, using running sums. */
export function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  if (r <= 0) return src.slice();
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    let cnt = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) {
      acc += src[row + x];
      cnt++;
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / cnt;
      const add = x + r + 1;
      const rem = x - r;
      if (add < w) {
        acc += src[row + add];
        cnt++;
      }
      if (rem >= 0) {
        acc -= src[row + rem];
        cnt--;
      }
    }
  }
  // Columns, one row at a time (a running sum per column): walking down each column misses the cache on every pixel.
  const acc = new Float64Array(w);
  let cnt = 0;
  for (let y = 0; y <= Math.min(r, h - 1); y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) acc[x] += tmp[row + x];
    cnt++;
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) out[row + x] = acc[x] / cnt;
    const add = y + r + 1;
    const rem = y - r;
    if (add < h) {
      const from = add * w;
      for (let x = 0; x < w; x++) acc[x] += tmp[from + x];
      cnt++;
    }
    if (rem >= 0) {
      const from = rem * w;
      for (let x = 0; x < w; x++) acc[x] -= tmp[from + x];
      cnt--;
    }
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
