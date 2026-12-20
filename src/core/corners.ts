/**
 * Automatic detection of the printed sheet's four corners.
 *
 * 1. Work on a ~480 px downscale.
 * 2. Build a coarse foreground mask (mode specific), keep the largest blob and
 *    take its four diagonal extremes as a coarse quad.
 * 3. Refine each side independently: search lines near the coarse side (two
 *    end offsets along the inward normal) for the strongest step edge in the
 *    expected direction, then intersect the four refined lines.
 */
import { boxBlur, downscale, luma, type RgbaImage } from "./image";
import type { Point, SheetCorners } from "./geometry";
import type { PhotoMode } from "./types";

const WORK_SIZE = 480;

export interface QuadTLTRBRBL {
  tl: Point;
  tr: Point;
  br: Point;
  bl: Point;
}

function otsu(values: Float32Array, mask?: Uint8Array): number {
  const hist = new Float64Array(256);
  let tot = 0;
  for (let i = 0; i < values.length; i++) {
    if (mask && !mask[i]) continue;
    hist[Math.max(0, Math.min(255, values[i] | 0))]++;
    tot++;
  }
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sB = 0,
    wB = 0,
    best = -1,
    th = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = tot - wB;
    if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB;
    const mF = (sum - sB) / wF;
    const v = wB * wF * (mB - mF) ** 2;
    if (v > best) {
      best = v;
      th = t;
    }
  }
  return th;
}

/** Largest 4-connected component of a binary mask. */
/**
 * Largest 4-connected component of a binary mask; with `keepShare` < 1, every
 * component at least that share of the largest one's size (pieces laid out
 * with wide gaps, e.g. a coarse test with whole rows of patches missing).
 */
export function largestComponent(mask: Uint8Array, w: number, h: number, keepShare = 1): Uint8Array {
  const sizes: number[] = [0];
  const label = new Int32Array(w * h);
  const stack: number[] = [];
  let bestLabel = 0,
    bestSize = 0,
    next = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    next++;
    let size = 0;
    stack.push(i);
    label[i] = next;
    while (stack.length) {
      const p = stack.pop()!;
      size++;
      const x = p % w;
      const y = (p - x) / w;
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) {
        if (q >= 0 && mask[q] && !label[q]) {
          label[q] = next;
          stack.push(q);
        }
      }
    }
    sizes.push(size);
    if (size > bestSize) {
      bestSize = size;
      bestLabel = next;
    }
  }
  const keep = sizes.map((s, l) => l > 0 && (l === bestLabel || (keepShare < 1 && s >= keepShare * bestSize)));
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = keep[label[i]] ? 1 : 0;
  return out;
}

/** Share of the ring around a component's bounding box (margin m) that must be bare screen for it to be kept. */
const ON_SCREEN_MIN_SHARE = 0.25;

/**
 * Keeps the largest component, plus the others whose surrounding ring (bounding box grown by m, minus the
 * box) is at least ON_SCREEN_MIN_SHARE bare screen (blurred luma ≥ upper).
 */
function onScreenComponents(mask: Uint8Array, lb: Float32Array, w: number, h: number, upper: number, m: number): Uint8Array {
  const label = new Int32Array(w * h);
  const boxes: { x0: number; y0: number; x1: number; y1: number; size: number }[] = [];
  const stack: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i]) continue;
    const b = { x0: w, y0: h, x1: -1, y1: -1, size: 0 };
    boxes.push(b);
    label[i] = boxes.length;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % w;
      const y = (p - x) / w;
      b.size++;
      b.x0 = Math.min(b.x0, x);
      b.x1 = Math.max(b.x1, x);
      b.y0 = Math.min(b.y0, y);
      b.y1 = Math.max(b.y1, y);
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) {
        if (q >= 0 && mask[q] && !label[q]) {
          label[q] = boxes.length;
          stack.push(q);
        }
      }
    }
  }
  if (boxes.length <= 1) return mask;
  const largest = boxes.reduce((bi, b, i) => (b.size > boxes[bi].size ? i : bi), 0);
  const keep = boxes.map((b, i) => {
    if (i === largest) return true;
    let bright = 0;
    let n = 0;
    for (let y = Math.max(0, b.y0 - m); y <= Math.min(h - 1, b.y1 + m); y++) {
      for (let x = Math.max(0, b.x0 - m); x <= Math.min(w - 1, b.x1 + m); x++) {
        if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) continue;
        n++;
        if (lb[y * w + x] >= upper) bright++;
      }
    }
    return n > 0 && bright >= ON_SCREEN_MIN_SHARE * n;
  });
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = label[i] && keep[label[i] - 1] ? 1 : 0;
  return out;
}

/** Morphological closing (dilate then erode) with a square of radius r, via box sums. */
export function closeMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask;
  const f = Float32Array.from(mask);
  const dil = boxBlur(f, w, h, r);
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = dil[i] > 1e-6 ? 1 : 0;
  const ero = boxBlur(d, w, h, r);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = ero[i] > 1 - 1e-6 ? 1 : 0;
  return out;
}

/** Morphological opening (erode then dilate): drops strips thinner than 2r + 1 px. */
export function openMask(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return mask;
  const ero = boxBlur(Float32Array.from(mask), w, h, r);
  const e = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) e[i] = ero[i] > 1 - 1e-6 ? 1 : 0;
  const dil = boxBlur(e, w, h, r);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = dil[i] > 1e-6 ? 1 : 0;
  return out;
}

function foregroundMask(img: RgbaImage, mode: PhotoMode, closeRadius = 0, keepShare = 1): Uint8Array {
  const { width: w, height: h, data } = img;
  const n = w * h;
  const mask = new Uint8Array(n);
  if (mode === "backlit") {
    // Sheet: warm (R > B) mid-bright; screen behind it is usually neutral/bluish white,
    // bezel and desk are dark.
    const warm = new Float32Array(n);
    const L = luma(img);
    for (let i = 0; i < n; i++) warm[i] = data[i * 4] - data[i * 4 + 2];
    const wb = boxBlur(warm, w, h, 2);
    const lb = boxBlur(L, w, h, 2);
    // A warm-tinted screen (night light / warm white point) passes the warmth
    // test too and would merge with the sheet into one screen-sized blob, so
    // also split the lit pixels by brightness: the translucent sheet is much
    // darker than the bare screen behind it. Only when the split is clear (a
    // bright screen class well above the rest), so a photo that is mostly
    // sheet keeps the old mask.
    let upper = 235;
    const lit = new Float32Array(n);
    let nLit = 0;
    for (let i = 0; i < n; i++) if (lb[i] > 90) lit[nLit++] = lb[i];
    if (nLit > 0) {
      const vals = lit.subarray(0, nLit);
      const t = otsu(vals);
      let lo = 0,
        nlo = 0,
        hi = 0,
        nhi = 0;
      for (const v of vals) {
        if (v > t) {
          hi += v;
          nhi++;
        } else {
          lo += v;
          nlo++;
        }
      }
      if (nlo && nhi && hi / nhi >= 190 && hi / nhi - lo / nlo >= 40 && nhi >= 0.05 * nLit) upper = Math.min(upper, t);
    }
    for (let i = 0; i < n; i++) mask[i] = wb[i] > 4 && lb[i] > 90 && lb[i] < upper ? 1 : 0;
    if (upper < 235) {
      // The blurred edge between the bright screen and a dark bezel passes
      // through the sheet's brightness: a thin line that would join the sheet
      // to the bezel's whole length. Open it away.
      const opened = openMask(mask, w, h, 2);
      mask.set(opened);
    }
    // A ladder sheet is many strips with thin gaps: close them into one blob.
    if (closeRadius > 0) {
      const kept = largestComponent(closeMask(mask, w, h, closeRadius), w, h, keepShare);
      // Extra blobs (keepShare < 1: patches split off by missing rows) must lie on the lit screen: a lit,
      // warm object beside the monitor (a CO2 display under the bezel) passed the colour test and pulled the
      // front corners off the sheet. Only when the screen class is clear (upper < 235).
      return keepShare < 1 && upper < 235 ? onScreenComponents(kept, lb, w, h, upper, closeRadius * 3) : kept;
    }
  } else {
    // Bed plate + sheet are much brighter than the dark printer frame.
    const L = luma(img);
    const m = boxBlur(L, w, h, 3);
    const sq = boxBlur(
      L.map((v) => v * v),
      w,
      h,
      3,
    );
    const score = new Float32Array(n);
    for (let i = 0; i < n; i++) score[i] = m[i] - 1.5 * Math.sqrt(Math.max(0, sq[i] - m[i] * m[i]));
    const th = otsu(score);
    for (let i = 0; i < n; i++) mask[i] = score[i] > th ? 1 : 0;
  }
  return largestComponent(mask, w, h);
}

function diagonalExtremes(mask: Uint8Array, w: number, h: number): QuadTLTRBRBL {
  let tl = { v: Infinity, p: { x: 0, y: 0 } };
  let br = { v: -Infinity, p: { x: 0, y: 0 } };
  let tr = { v: -Infinity, p: { x: 0, y: 0 } };
  let bl = { v: Infinity, p: { x: 0, y: 0 } };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      const s = x + y;
      const d = x - y;
      if (s < tl.v) tl = { v: s, p: { x, y } };
      if (s > br.v) br = { v: s, p: { x, y } };
      if (d > tr.v) tr = { v: d, p: { x, y } };
      if (d < bl.v) bl = { v: d, p: { x, y } };
    }
  }
  return { tl: tl.p, tr: tr.p, br: br.p, bl: bl.p };
}

function sample(L: Float32Array, w: number, h: number, x: number, y: number): number {
  const xi = Math.max(0, Math.min(w - 1, Math.round(x)));
  const yi = Math.max(0, Math.min(h - 1, Math.round(y)));
  return L[yi * w + xi];
}

interface Line {
  a: Point;
  b: Point;
}

/**
 * Search near side a→b for the best step edge. `sign` = +1 means the inside is
 * brighter than the outside, -1 darker, 0 either.
 */
function refineSide(
  L: Float32Array,
  w: number,
  h: number,
  a: Point,
  b: Point,
  centroid: Point,
  range: [number, number],
  sign: number,
  T: Float32Array | null,
): Line {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  let nx = -dy / len;
  let ny = dx / len;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  if ((centroid.x - mid.x) * nx + (centroid.y - mid.y) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  const band = 3;
  const samples = 60;
  // Only use the middle 80% of the side so the corners (and tabs) don't dominate.
  const ts = Array.from({ length: samples }, (_, i) => 0.1 + (0.8 * i) / (samples - 1));
  let best = { score: -Infinity, o1: 0, o2: 0 };
  for (let o1 = range[0]; o1 <= range[1]; o1++) {
    for (let o2 = range[0]; o2 <= range[1]; o2++) {
      if (Math.abs(o1 - o2) > (range[1] - range[0]) * 0.6) continue;
      let inside = 0;
      let outside = 0;
      let texIn = 0;
      let texOut = 0;
      for (const t of ts) {
        const o = o1 + (o2 - o1) * t;
        const px = a.x + dx * t + nx * o;
        const py = a.y + dy * t + ny * o;
        for (let k = 1; k <= band; k++) {
          inside += sample(L, w, h, px + nx * k, py + ny * k);
          outside += sample(L, w, h, px - nx * k, py - ny * k);
          if (T) {
            texIn += sample(T, w, h, px + nx * k, py + ny * k);
            texOut += sample(T, w, h, px - nx * k, py - ny * k);
          }
        }
      }
      const diff = (inside - outside + 3 * (texOut - texIn)) / (samples * band);
      const score = sign === 0 ? Math.abs(diff) : diff * sign;
      if (score > best.score) best = { score, o1, o2 };
    }
  }
  return {
    a: { x: a.x + nx * best.o1, y: a.y + ny * best.o1 },
    b: { x: b.x + nx * best.o2, y: b.y + ny * best.o2 },
  };
}

function intersect(l1: Line, l2: Line): Point {
  const x1 = l1.a.x,
    y1 = l1.a.y,
    x2 = l1.b.x,
    y2 = l1.b.y;
  const x3 = l2.a.x,
    y3 = l2.a.y,
    x4 = l2.b.x,
    y4 = l2.b.y;
  const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (Math.abs(d) < 1e-9) return { x: (x2 + x3) / 2, y: (y2 + y3) / 2 };
  const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d;
  return { x: x1 + t * (x2 - x1), y: y1 + t * (y2 - y1) };
}

/** Detect the sheet quad in image pixel coordinates (TL, TR, BR, BL as seen in the image). */
export function detectQuad(img: RgbaImage, mode: PhotoMode, opts: { closeRadius?: number; keepShare?: number } = {}): QuadTLTRBRBL {
  const { image: small, scale } = downscale(img, WORK_SIZE);
  const w = small.width;
  const h = small.height;
  const mask = foregroundMask(small, mode, opts.closeRadius ?? 0, opts.keepShare ?? 1);
  const coarse = diagonalExtremes(mask, w, h);
  const L = boxBlur(luma(small), w, h, 1);
  const c = {
    x: (coarse.tl.x + coarse.tr.x + coarse.br.x + coarse.bl.x) / 4,
    y: (coarse.tl.y + coarse.tr.y + coarse.br.y + coarse.bl.y) / 4,
  };
  const size = Math.sqrt(
    Math.abs(
      (coarse.tr.x - coarse.bl.x) * (coarse.br.y - coarse.tl.y) -
        (coarse.br.x - coarse.tl.x) * (coarse.tr.y - coarse.bl.y),
    ) / 2,
  );
  // On-bed: the coarse mask is the whole PEI plate; the sheet edge lies a few %
  // inside it and the sheet is brighter than the PEI border. Backlit: the mask
  // already is the sheet, so just snap to the nearest strong edge.
  const range: [number, number] =
    mode === "backlit"
      ? [-Math.round(size * 0.02), Math.round(size * 0.02)]
      : [-Math.round(size * 0.01), Math.round(size * 0.12)];
  const sign = mode === "backlit" ? 0 : 1;
  const T = mode === "backlit" ? null : textureMap(img, w, h);
  const top = refineSide(L, w, h, coarse.tl, coarse.tr, c, range, sign, T);
  const right = refineSide(L, w, h, coarse.tr, coarse.br, c, range, sign, T);
  const bottom = refineSide(L, w, h, coarse.br, coarse.bl, c, range, sign, T);
  const left = refineSide(L, w, h, coarse.bl, coarse.tl, c, range, sign, T);
  const up = (p: Point) => ({ x: (p.x + 0.5) / scale - 0.5, y: (p.y + 0.5) / scale - 0.5 });
  return {
    tl: up(intersect(left, top)),
    tr: up(intersect(top, right)),
    br: up(intersect(right, bottom)),
    bl: up(intersect(bottom, left)),
  };
}

/**
 * Map an image-space point to where it lands after rotating the image clockwise
 * by `rotation` degrees and then mirroring horizontally if `flip`.
 */
export function orientPoint(p: Point, w: number, h: number, rotation: number, flip: boolean): { p: Point; w: number; h: number } {
  const r = (((Math.round(rotation / 90) % 4) + 4) % 4) as 0 | 1 | 2 | 3;
  let q: Point;
  let ow = w,
    oh = h;
  if (r === 0) q = { ...p };
  else if (r === 1) {
    q = { x: h - 1 - p.y, y: p.x };
    ow = h;
    oh = w;
  } else if (r === 2) q = { x: w - 1 - p.x, y: h - 1 - p.y };
  else {
    q = { x: p.y, y: w - 1 - p.x };
    ow = h;
    oh = w;
  }
  if (flip) q.x = ow - 1 - q.x;
  return { p: q, w: ow, h: oh };
}

/**
 * Name the detected image-space corners by bed position. `rotation`/`flip`
 * describe how to turn the photo so that the bed's front edge is at the bottom
 * and the bed's left side on the left.
 */
export function nameCorners(quad: QuadTLTRBRBL, w: number, h: number, rotation = 0, flip = false): SheetCorners {
  const pts = [quad.tl, quad.tr, quad.br, quad.bl];
  const oriented = pts.map((p) => ({ orig: p, o: orientPoint(p, w, h, rotation, flip).p }));
  const pick = (fx: number, fy: number) =>
    oriented.reduce((best, cur) => (cur.o.x * fx + cur.o.y * fy > best.o.x * fx + best.o.y * fy ? cur : best)).orig;
  return {
    frontLeft: pick(-1, 1),
    frontRight: pick(1, 1),
    backRight: pick(1, -1),
    backLeft: pick(-1, -1),
  };
}

export function detectCorners(img: RgbaImage, mode: PhotoMode, rotation = 0, flip = false): SheetCorners {
  return nameCorners(detectQuad(img, mode), img.width, img.height, rotation, flip);
}

/**
 * Fine-scale local standard deviation (PEI sparkle is high, the printed sheet
 * is smooth), computed at ~1000 px and averaged down to the work size.
 */
function textureMap(img: RgbaImage, w: number, h: number): Float32Array {
  const { image: mid } = downscale(img, 1000);
  const mw = mid.width;
  const mh = mid.height;
  const L = luma(mid);
  const m = boxBlur(L, mw, mh, 1);
  const sq = boxBlur(
    L.map((v) => v * v),
    mw,
    mh,
    1,
  );
  const out = new Float32Array(w * h);
  const cnt = new Float32Array(w * h);
  for (let y = 0; y < mh; y++) {
    const ty = Math.min(h - 1, Math.floor((y * h) / mh));
    for (let x = 0; x < mw; x++) {
      const tx = Math.min(w - 1, Math.floor((x * w) / mw));
      const i = y * mw + x;
      out[ty * w + tx] += Math.sqrt(Math.max(0, sq[i] - m[i] * m[i]));
      cnt[ty * w + tx]++;
    }
  }
  for (let i = 0; i < w * h; i++) out[i] = cnt[i] ? out[i] / cnt[i] : 0;
  return out;
}
