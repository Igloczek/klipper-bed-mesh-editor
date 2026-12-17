/**
 * Synthetic photo of a printed coarse Z test, backlit (patches on a bright
 * screen) or on the bed (white PLA on a textured gold PEI plate).
 *
 * `truth` is the global Z error as the correction that fixes it (mm, + raises
 * the nozzle): the patch printed at offset == truth is perfect. A patch's
 * error is offset − truth: > 0 too high (gaps; past `partialAt` part of it is
 * gone, past `missingAt` all of it), < 0 too close (ridges).
 */
import { applyHomography, solveHomography, type Point } from "@/core/geometry";
import { createImage, type RgbaImage } from "@/core/image";
import { coarsePatchRects, type CoarseLayout } from "@/core/ladder/coarse";

export interface CoarseSynthOptions {
  mode?: "backlit" | "on-bed";
  width?: number;
  height?: number;
  /** Image positions of the BLOCK's corners. Default: front at the bottom, slight perspective. */
  corners?: { frontLeft: Point; frontRight: Point; backRight: Point; backLeft: Point };
  seed?: number;
  partialAt?: number;
  missingAt?: number;
  /** Too close: patches with offset − truth ≤ −closeMissingAt printed nothing / welded and tore when peeled. */
  closeMissingAt?: number;
  /** Extra patches (by rank) that are gone. */
  dropRanks?: number[];
  /** Per-patch placement error (mm), as when peeled patches are laid on the screen by hand. */
  jitterMm?: number;
}

function hash(a: number, b: number, seed: number) {
  let h = (a * 374761393 + b * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export const DEFAULT_COARSE_CORNERS = {
  frontLeft: { x: 330, y: 1180 },
  frontRight: { x: 1480, y: 1160 },
  backRight: { x: 1430, y: 330 },
  backLeft: { x: 370, y: 310 },
};

export function renderCoarsePhoto(layout: CoarseLayout, truth: number, opts: CoarseSynthOptions = {}): RgbaImage {
  const W = opts.width ?? 1800;
  const H = opts.height ?? 1500;
  const seed = opts.seed ?? 1;
  const mode = opts.mode ?? "backlit";
  const partialAt = opts.partialAt ?? 0.11;
  const missingAt = opts.missingAt ?? 0.16;
  const c = opts.corners ?? DEFAULT_COARSE_CORNERS;
  const b = layout.block;
  const h = solveHomography([c.frontLeft, c.frontRight, c.backRight, c.backLeft], [
    { x: b.x0, y: b.y0 },
    { x: b.x1, y: b.y0 },
    { x: b.x1, y: b.y1 },
    { x: b.x0, y: b.y1 },
  ])!;
  const pieces = layout.patches.map((p, k) => {
    const err = p.offset - truth;
    const jx = opts.jitterMm ? (hash(k, 1, seed + 3) - 0.5) * 2 * opts.jitterMm : 0;
    const jy = opts.jitterMm ? (hash(k, 2, seed + 3) - 0.5) * 2 * opts.jitterMm : 0;
    let rects = coarsePatchRects(layout, p).map((r) => ({ x0: r.x0 + jx, x1: r.x1 + jx, y0: r.y0 + jy, y1: r.y1 + jy }));
    if (err > missingAt || (opts.closeMissingAt !== undefined && err <= -opts.closeMissingAt) || opts.dropRanks?.includes(p.rank)) rects = [];
    else if (err > partialAt) rects = rects.map((r) => ({ ...r, x1: r.x0 + (r.x1 - r.x0) * 0.45 })); // torn: less than half left
    return { err, rects };
  });
  const screen = mode === "backlit" ? [246, 247, 250] : [150, 112, 52];
  const plastic = mode === "backlit" ? [205, 186, 150] : [178, 174, 160];
  const img = createImage(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const n = (hash(x, y, seed) - 0.5) * 6;
      let col = screen;
      if (mode === "on-bed") {
        const sparkle = (hash(x >> 1, y >> 1, seed + 11) - 0.5) * 30;
        col = screen.map((v) => v + sparkle);
      }
      const p = applyHomography(h, { x, y });
      for (const pc of pieces) {
        if (!pc.rects.some((r) => p.x >= r.x0 && p.x < r.x1 && p.y >= r.y0 && p.y < r.y1)) continue;
        let f = 1;
        let leak = 0;
        if (pc.err > 0) {
          const prob = Math.min(1, pc.err / 0.1) * 0.08;
          if (hash(Math.floor(p.x / 0.3), Math.floor(p.y / 0.3), seed + 7) < prob) leak = 0.85;
        } else if (pc.err < 0) {
          const amp = Math.min(1, -pc.err / 0.1) * 0.6;
          const wave = Math.max(0, Math.sin((2 * Math.PI * p.y) / 1.6 + 0.8 * Math.sin((2 * Math.PI * p.x) / 9)));
          // Thicker plastic: darker against the light, brighter (whiter) on the bed.
          f = mode === "backlit" ? 1 - amp * wave : 1 + 0.4 * amp * wave;
        }
        col = plastic.map((v, i) => Math.min(255, v * f) * (1 - leak) + screen[i] * leak);
        break;
      }
      img.data[o] = Math.max(0, Math.min(255, col[0] + n));
      img.data[o + 1] = Math.max(0, Math.min(255, col[1] + n));
      img.data[o + 2] = Math.max(0, Math.min(255, col[2] + n));
      img.data[o + 3] = 255;
    }
  }
  return img;
}
