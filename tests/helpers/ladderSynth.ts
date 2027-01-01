/**
 * Synthetic backlit photo of a printed ladder sheet (zones of touching patches,
 * with the binding frame when the layout has one: band and ribs two layers
 * thick, so darker against the screen). v1.5.4 texture model (from the real
 * v1.5.3 print): the right patch is the smoothest. Too HIGH = extrusion lines
 * that did not merge (bright gaps between them); too CLOSE = a thin film that
 * leaks light too (brighter overall, mottled: the trap that inverted the
 * v1.0 brightness scorer) with dark wavy ridges.
 *
 * `closeness(x, y)` is the true Z error field in mm: how much too close the
 * nozzle is at bed point (x, y), i.e. the mesh delta that would fix it. A
 * patch printed with offset `o` is perfect where o == closeness.
 */
import { applyHomography, solveHomography, type Point } from "@/core/geometry";
import { createImage, type RgbaImage } from "@/core/image";
import type { LadderLayout, Rect } from "@/core/ladder/layout";

export interface SynthOptions {
  width?: number;
  height?: number;
  /** Image positions of the sheet's bed corners. Default: front at the bottom, roughly centred, slight perspective. */
  corners?: { frontLeft: Point; frontRight: Point; backRight: Point; backLeft: Point };
  seed?: number;
  /** Zones printed with no visible defect on any patch (an unreadable zone). */
  blankZones?: [number, number][];
  /** Patches that peeled off / never stuck: the screen shows through (the frame stays); (x, y) in bed mm for a partly torn patch. */
  missing?: (patch: LadderLayout["patches"][number], x: number, y: number) => boolean;
  /**
   * Patches printed as a smooth, translucent film (no ridges, no gaps): the light leak (0…1) through it,
   * or undefined for the normal model. A worst case for the texture reading: as smooth as the right patch.
   */
  film?: (patch: LadderLayout["patches"][number]) => number | undefined;
  /** Scale of the too-high gap fraction (1 = default; < 1: too-high patches roughen less than too-close ones). */
  highGain?: number;
  /** Average k×k sub-samples per pixel (a camera integrates over the pixel; 1 = point sampling). */
  supersample?: number;
  /** Brightness factor per patch (e.g. patches brighter with offset). */
  gain?: (patch: LadderLayout["patches"][number]) => number;
  /** Dark surround at these bed coordinates (an object beside the sheet, e.g. a bezel). */
  dark?: (x: number, y: number) => boolean;
  /** Darkness of the two-layer outer band (default 0.62; real photos read band/inner 0.69–0.89, ~0.88 here). */
  bandFactor?: number;
  /** Grey level (0–255) of the `dark` areas (default 28). */
  darkLevel?: number;
  /** Bare screen at these bed coordinates (e.g. a torn-off piece of the frame band). */
  bright?: (x: number, y: number) => boolean;
}

function hash(a: number, b: number, seed: number) {
  let h = (a * 374761393 + b * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function renderLadderPhoto(layout: LadderLayout, closeness: (x: number, y: number) => number, opts: SynthOptions = {}): RgbaImage {
  const W = opts.width ?? 1800;
  const H = opts.height ?? 1500;
  const seed = opts.seed ?? 1;
  const c = opts.corners ?? {
    frontLeft: { x: 260, y: 1400 },
    frontRight: { x: 1560, y: 1380 },
    backRight: { x: 1500, y: 110 },
    backLeft: { x: 300, y: 90 },
  };
  const s = layout.sheet;
  // image -> bed mm
  const h = solveHomography(
    [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    [
      { x: s.x0, y: s.y0 },
      { x: s.x1, y: s.y0 },
      { x: s.x1, y: s.y1 },
      { x: s.x0, y: s.y1 },
    ],
  )!;
  const areaAt = areaLookup(layout);
  const img = createImage(W, H);
  const data = img.data;
  const border = 30;
  const k = Math.max(1, Math.round(opts.supersample ?? 1));
  const kk = k * k;
  const darkLevel = opts.darkLevel ?? 28;
  const isBlank = (st: LadderLayout["patches"][number]) => !!opts.blankZones?.some(([bx, by]) => bx === st.zx && by === st.zy);
  // Colour of the last sample (colorAt writes here: one array per sample would dominate the render).
  let r = 0;
  let g = 0;
  let b = 0;
  const set = (c3: readonly number[]) => {
    r = c3[0];
    g = c3[1];
    b = c3[2];
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const n = (hash(x, y, seed) - 0.5) * 6;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let sy = 0; sy < k; sy++)
        for (let sx = 0; sx < k; sx++) {
          colorAt(x + (k > 1 ? (sx + 0.5) / k - 0.5 : 0), y + (k > 1 ? (sy + 0.5) / k - 0.5 : 0));
          sr += r / kk;
          sg += g / kk;
          sb += b / kk;
        }
      data[o] = Math.max(0, Math.min(255, sr + n));
      data[o + 1] = Math.max(0, Math.min(255, sg + n));
      data[o + 2] = Math.max(0, Math.min(255, sb + n));
      data[o + 3] = 255;
    }
  }
  return img;

  function colorAt(x: number, y: number): void {
    if (x < border || y < border || x >= W - border || y >= H - border) return set(SURROUND);
    const { x: px, y: py } = applyHomography(h, { x, y });
    if (opts.dark?.(px, py)) {
      r = g = darkLevel;
      b = darkLevel + 2;
      return;
    }
    if (opts.bright?.(px, py)) return set(SCREEN);
    const area = areaAt(px, py);
    if (!area) return set(SCREEN);
    const st = area.patch;
    if (area.frame) {
      // Frame: two layers where both are printed (band, rib over a strip or a patch edge);
      // one at the band's cuts.
      const bk = layout.block;
      const outer = px < bk.x0 || px >= bk.x1 || py < bk.y0 || py >= bk.y1;
      const f = area.twoLayers ? (outer ? (opts.bandFactor ?? 0.62) : 0.62) : 0.85;
      r = SHEET[0] * f;
      g = SHEET[1] * f;
      b = SHEET[2] * f;
      return;
    }
    if (!st || opts.missing?.(st, px, py)) return set(SCREEN);
    const err = isBlank(st) ? 0 : st.offset - closeness(px, py); // > 0: nozzle too high
    const film = opts.film?.(st);
    let f = 1;
    let leak = 0;
    if (film !== undefined) leak = film;
    else if (err > 0) {
      // Too high: the extrusion lines (along X, 0.45 mm pitch) come out narrower (the same volume
      // over a taller gap) and do not merge: the screen shows between them, a gap fraction
      // err / (0.2 + err) of the pitch, varying ±30% from one 2.5 mm stretch of line to the next.
      const line = Math.floor(py / 0.45);
      const along = py / 0.45 - line;
      const gap = (opts.highGain ?? 1) * Math.max(0, err / (0.2 + err) - 0.07) * (0.7 + 0.6 * hash(line, Math.floor(px / 2.5), seed + 7));
      if (along < gap) leak = 0.6;
    } else if (err < 0) {
      // Too close: a thin, over-squished film. It is translucent (brighter overall: the light leak
      // that a brightness scorer misreads as gaps), mottled by the bed texture showing through,
      // and ploughed into dark wavy ridges.
      const e = Math.min(2.5, -err / 0.1);
      leak = 0.15 * e;
      const mott = hash(Math.floor(px / 0.35), Math.floor(py / 0.35), seed + 11);
      if (mott > 0.85) leak += 0.15 * e;
      const wave = Math.sin((2 * Math.PI * py) / 1.6 + 0.8 * Math.sin((2 * Math.PI * px) / 9));
      f = 1 - 0.3 * e * Math.max(0, wave);
    }
    const gain = opts.gain?.(st) ?? 1;
    r = (SHEET[0] * f * (1 - leak) + SCREEN[0] * leak) * gain;
    g = (SHEET[1] * f * (1 - leak) + SCREEN[1] * leak) * gain;
    b = (SHEET[2] * f * (1 - leak) + SCREEN[2] * leak) * gain;
  }
}

const SCREEN = [246, 247, 250] as const;
const SHEET = [205, 186, 150] as const;
const SURROUND = [28, 28, 30] as const;

/** What is printed at a bed point: a patch, the frame (one or two layers of plastic), or both. */
interface Area {
  patch: LadderLayout["patches"][number] | undefined;
  frame: boolean;
  twoLayers: boolean;
}

/**
 * Bed point -> what is printed there (undefined: nothing). Every rectangle test is half-open (>= x0, < x1), so the
 * answer is constant between two neighbouring rectangle edges: it is worked out once per cell of the grid of all
 * edges. Scanning the layout's hundreds of rectangles for every pixel took 70 % of the ladder tests' time.
 */
function areaLookup(layout: LadderLayout): (x: number, y: number) => Area | undefined {
  const layer1 = layout.frame?.layer1 ?? [];
  const layer2 = layout.frame?.layer2 ?? [];
  const rects: Rect[] = [...layout.zones.map((z) => z.rect), ...layout.patches.map((p) => p.rect), ...layer1, ...layer2];
  const sorted = (v: number[]) => Float64Array.from(new Set(v)).sort();
  const xs = sorted(rects.flatMap((r) => [r.x0, r.x1]));
  const ys = sorted(rects.flatMap((r) => [r.y0, r.y1]));
  const inside = (r: Rect, x: number, y: number) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1;
  const cells: (Area | undefined)[] = [];
  for (const y of ys)
    for (const x of xs) {
      const zone = layout.zones.find((z) => inside(z.rect, x, y));
      const patch = zone && layout.patches.find((p) => p.zx === zone.zx && p.zy === zone.zy && inside(p.rect, x, y));
      const l1 = layer1.some((r) => inside(r, x, y));
      const l2 = layer2.some((r) => inside(r, x, y));
      cells.push(patch || l1 || l2 ? { patch, frame: l1 || l2, twoLayers: l2 && (l1 || !!patch) } : undefined);
    }
  // Neighbouring pixels are neighbouring bed points: walk from the last cell.
  let i = 0;
  let j = 0;
  return (x, y) => {
    while (i >= 0 && x < xs[i]) i--;
    while (i + 1 < xs.length && x >= xs[i + 1]) i++;
    while (j >= 0 && y < ys[j]) j--;
    while (j + 1 < ys.length && y >= ys[j + 1]) j++;
    return i < 0 || j < 0 ? undefined : cells[j * xs.length + i];
  };
}
