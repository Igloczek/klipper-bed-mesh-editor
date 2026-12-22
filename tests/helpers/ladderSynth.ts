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
  const { zonesX } = layout.params;
  const zoneOf = (x: number, y: number) => layout.zones.find((z) => x >= z.rect.x0 && x < z.rect.x1 && y >= z.rect.y0 && y < z.rect.y1);
  const patchesByZone = new Map<number, typeof layout.patches>();
  for (const st of layout.patches) {
    const k = st.zy * zonesX + st.zx;
    patchesByZone.set(k, [...(patchesByZone.get(k) ?? []), st]);
  }
  const inRects = (rs: Rect[] | undefined, x: number, y: number) => !!rs && rs.some((r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1);
  const img = createImage(W, H);
  const screen = [246, 247, 250];
  const sheet = [205, 186, 150];
  const border = 30;
  const k = Math.max(1, Math.round(opts.supersample ?? 1));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const n = (hash(x, y, seed) - 0.5) * 6;
      const sum = [0, 0, 0];
      for (let sy = 0; sy < k; sy++)
        for (let sx = 0; sx < k; sx++) {
          const c3 = colorAt(x + (k > 1 ? (sx + 0.5) / k - 0.5 : 0), y + (k > 1 ? (sy + 0.5) / k - 0.5 : 0));
          for (let i = 0; i < 3; i++) sum[i] += c3[i] / (k * k);
        }
      img.data[o] = Math.max(0, Math.min(255, sum[0] + n));
      img.data[o + 1] = Math.max(0, Math.min(255, sum[1] + n));
      img.data[o + 2] = Math.max(0, Math.min(255, sum[2] + n));
      img.data[o + 3] = 255;
    }
  }
  return img;

  function colorAt(x: number, y: number): number[] {
      let col: number[];
      if (x < border || y < border || x >= W - border || y >= H - border) col = [28, 28, 30];
      else {
        col = screen;
        const p = applyHomography(h, { x, y });
        if (opts.dark?.(p.x, p.y)) return [opts.darkLevel ?? 28, opts.darkLevel ?? 28, (opts.darkLevel ?? 28) + 2];
        if (opts.bright?.(p.x, p.y)) return screen;
        const fr = layout.frame;
        const z = zoneOf(p.x, p.y);
        const st = z && patchesByZone.get(z.zy * zonesX + z.zx)!.find((q) => p.x >= q.rect.x0 && p.x < q.rect.x1 && p.y >= q.rect.y0 && p.y < q.rect.y1);
        if (fr && (inRects(fr.layer2, p.x, p.y) || inRects(fr.layer1, p.x, p.y))) {
          // Frame: two layers where both are printed (band, rib over a strip or a patch edge);
          // one at the band's cuts.
          const two = inRects(fr.layer2, p.x, p.y) && (inRects(fr.layer1, p.x, p.y) || st);
          const bk = layout.block;
          const outer = p.x < bk.x0 || p.x >= bk.x1 || p.y < bk.y0 || p.y >= bk.y1;
          const tw = outer ? (opts.bandFactor ?? 0.62) : 0.62;
          col = sheet.map((v) => v * (two ? tw : 0.85));
        } else if (st && opts.missing?.(st, p.x, p.y)) {
          col = screen;
        } else if (st) {
          const blank = opts.blankZones?.some(([bx, by]) => bx === st.zx && by === st.zy);
          const err = blank ? 0 : st.offset - closeness(p.x, p.y); // > 0: nozzle too high
          const film = opts.film?.(st);
          let f = 1;
          let leak = 0;
          if (film !== undefined) leak = film;
          else if (err > 0) {
            // Too high: the extrusion lines (along X, 0.45 mm pitch) come out narrower (the same volume
            // over a taller gap) and do not merge: the screen shows between them, a gap fraction
            // err / (0.2 + err) of the pitch, varying ±30% from one 2.5 mm stretch of line to the next.
            const line = Math.floor(p.y / 0.45);
            const along = p.y / 0.45 - line;
            const g = (opts.highGain ?? 1) * Math.max(0, err / (0.2 + err) - 0.07) * (0.7 + 0.6 * hash(line, Math.floor(p.x / 2.5), seed + 7));
            if (along < g) leak = 0.6;
          } else if (err < 0) {
            // Too close: a thin, over-squished film. It is translucent (brighter overall: the light leak
            // that a brightness scorer misreads as gaps), mottled by the bed texture showing through,
            // and ploughed into dark wavy ridges.
            const e = Math.min(2.5, -err / 0.1);
            leak = 0.15 * e;
            const mott = hash(Math.floor(p.x / 0.35), Math.floor(p.y / 0.35), seed + 11);
            if (mott > 0.85) leak += 0.15 * e;
            const wave = Math.sin((2 * Math.PI * p.y) / 1.6 + 0.8 * Math.sin((2 * Math.PI * p.x) / 9));
            f = 1 - 0.3 * e * Math.max(0, wave);
          }
          col = sheet.map((v, i) => (v * f * (1 - leak) + screen[i] * leak) * (opts.gain?.(st) ?? 1));
        }
      }
      return col;
  }
}
