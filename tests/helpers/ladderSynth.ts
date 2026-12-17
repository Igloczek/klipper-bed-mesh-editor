/**
 * Synthetic backlit photo of a printed ladder sheet (zones of touching patches,
 * with the binding frame when the layout has one: band and ribs two layers
 * thick, so darker against the screen), using the v1.0 feature
 * model: where the nozzle was too HIGH the layer has gaps (bright specks of
 * the screen shining through), where it was too CLOSE it has dark wavy ridges.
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
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const n = (hash(x, y, seed) - 0.5) * 6;
      let col: number[];
      if (x < border || y < border || x >= W - border || y >= H - border) col = [28, 28, 30];
      else {
        col = screen;
        const p = applyHomography(h, { x, y });
        const fr = layout.frame;
        const z = zoneOf(p.x, p.y);
        const st = z && patchesByZone.get(z.zy * zonesX + z.zx)!.find((q) => p.x >= q.rect.x0 && p.x < q.rect.x1 && p.y >= q.rect.y0 && p.y < q.rect.y1);
        if (fr && (inRects(fr.layer2, p.x, p.y) || inRects(fr.layer1, p.x, p.y))) {
          // Frame: two layers where both are printed (band, rib over a strip or a patch edge);
          // one at the band's cuts.
          const two = inRects(fr.layer2, p.x, p.y) && (inRects(fr.layer1, p.x, p.y) || st);
          col = sheet.map((v) => v * (two ? 0.62 : 0.85));
        } else if (st && opts.missing?.(st, p.x, p.y)) {
          col = screen;
        } else if (st) {
          const blank = opts.blankZones?.some(([bx, by]) => bx === st.zx && by === st.zy);
          const err = blank ? 0 : st.offset - closeness(p.x, p.y); // > 0: nozzle too high
          let f = 1;
          let leak = 0;
          if (err > 0) {
            // Gaps: 0.3 mm cells that let the screen through.
            const prob = Math.min(1, err / 0.1) * 0.08;
            if (hash(Math.floor(p.x / 0.3), Math.floor(p.y / 0.3), seed + 7) < prob) leak = 0.85;
          } else if (err < 0) {
            // Ridges: dark wavy bands across the patch.
            const amp = Math.min(1, -err / 0.1) * 0.6;
            const wave = Math.sin((2 * Math.PI * p.y) / 1.6 + 0.8 * Math.sin((2 * Math.PI * p.x) / 9));
            f = 1 - amp * Math.max(0, wave);
          }
          col = sheet.map((v, i) => v * f * (1 - leak) + screen[i] * leak);
        }
      }
      img.data[o] = Math.max(0, Math.min(255, col[0] + n));
      img.data[o + 1] = Math.max(0, Math.min(255, col[1] + n));
      img.data[o + 2] = Math.max(0, Math.min(255, col[2] + n));
      img.data[o + 3] = 255;
    }
  }
  return img;
}
