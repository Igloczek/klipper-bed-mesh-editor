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
  /** Per-patch placement error (mm) (v1 loose pieces laid by hand). */
  jitterMm?: number;
  /** false: no extrusion-line structure; the error shows only as isotropic noise of `noiseAmp` (indistinguishable from bed texture). */
  lines?: boolean;
  noiseAmp?: number;
  /** Too close by ≥ filmAt: a smooth, see-through film (no ridges), `filmMix` of the way to the background. */
  filmAt?: number;
  filmMix?: number;
}

function hash(a: number, b: number, seed: number) {
  let h = (a * 374761393 + b * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Image corners of the block for a synthetic photo: front at the bottom, slight perspective, the block's aspect. */
export function synthCorners(layout: CoarseLayout, W = 1800, H = 1500) {
  const aspect = (layout.block.x1 - layout.block.x0) / (layout.block.y1 - layout.block.y0);
  const h = Math.min(H * 0.62, (W * 0.62) / aspect);
  const w = h * aspect;
  const cx = W / 2;
  const cy = H / 2;
  return {
    frontLeft: { x: Math.round(cx - w / 2 - 20), y: Math.round(cy + h / 2 + 10) },
    frontRight: { x: Math.round(cx + w / 2 + 15), y: Math.round(cy + h / 2 - 10) },
    backRight: { x: Math.round(cx + w / 2 - 15), y: Math.round(cy - h / 2) },
    backLeft: { x: Math.round(cx - w / 2 + 20), y: Math.round(cy - h / 2 - 15) },
  };
}

const NO_PIECES: never[] = [];

/** Extrusion line pitch, mm. */
const PITCH = 0.45;

export function renderCoarsePhoto(layout: CoarseLayout, truth: number, opts: CoarseSynthOptions = {}): RgbaImage {
  const W = opts.width ?? 1800;
  const H = opts.height ?? 1500;
  const seed = opts.seed ?? 1;
  const mode = opts.mode ?? "backlit";
  const partialAt = opts.partialAt ?? 0.25;
  const missingAt = opts.missingAt ?? 0.3;
  const c = opts.corners ?? synthCorners(layout, W, H);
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
  const data = img.data;
  // Most pixels lie outside every piece: one box test instead of a scan of all their rectangles.
  const all = pieces.flatMap((q) => q.rects);
  const box = {
    x0: Math.min(...all.map((q) => q.x0)),
    x1: Math.max(...all.map((q) => q.x1)),
    y0: Math.min(...all.map((q) => q.y0)),
    y1: Math.max(...all.map((q) => q.y1)),
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const n = (hash(x, y, seed) - 0.5) * 6;
      const sparkle = mode === "on-bed" ? (hash(x >> 1, y >> 1, seed + 11) - 0.5) * 30 : 0;
      let r = screen[0] + sparkle;
      let g = screen[1] + sparkle;
      let bl = screen[2] + sparkle;
      const p = applyHomography(h, { x, y });
      const candidates = p.x >= box.x0 && p.x < box.x1 && p.y >= box.y0 && p.y < box.y1 ? pieces : NO_PIECES;
      for (const pc of candidates) {
        if (!pc.rects.some((q) => p.x >= q.x0 && p.x < q.x1 && p.y >= q.y0 && p.y < q.y1)) continue;
        // Extrusion lines run along X, PITCH apart. Too high: the lines separate (the background shows
        // between them, wider with the error). Too close: squish ridges/grooves across the lines.
        const phase = (((p.y / PITCH) % 1) + 1) % 1;
        let f = 1;
        let leak = 0;
        if (opts.filmAt !== undefined && pc.err <= -opts.filmAt) {
          leak = opts.filmMix ?? 0.6;
        } else if (opts.lines === false) {
          const amp = Math.min(1, Math.abs(pc.err) / 0.15) * (opts.noiseAmp ?? 0.3);
          f = 1 + amp * (hash(Math.floor(p.x / 0.25), Math.floor(p.y / 0.25), seed + 5) - 0.5);
        } else if (pc.err > 0.01) {
          const gapShare = Math.min(1, pc.err / 0.15) * 0.45;
          if (Math.abs(phase - 0.5) < gapShare / 2) leak = mode === "backlit" ? 0.85 : 0.9;
        } else if (pc.err < -0.01) {
          const amp = Math.min(1, -pc.err / 0.15);
          const wave = 0.5 + 0.5 * Math.sin(2 * Math.PI * phase) * (0.7 + 0.3 * Math.sin((2 * Math.PI * p.x) / 7));
          // Thicker plastic: darker against the light, brighter (whiter) on the bed.
          f = mode === "backlit" ? 1 - 0.45 * amp * wave : 1 + 0.25 * amp * (wave - 0.5);
        }
        r = Math.min(255, plastic[0] * f) * (1 - leak) + screen[0] * leak;
        g = Math.min(255, plastic[1] * f) * (1 - leak) + screen[1] * leak;
        bl = Math.min(255, plastic[2] * f) * (1 - leak) + screen[2] * leak;
        break;
      }
      data[o] = Math.max(0, Math.min(255, r + n));
      data[o + 1] = Math.max(0, Math.min(255, g + n));
      data[o + 2] = Math.max(0, Math.min(255, bl + n));
      data[o + 3] = 255;
    }
  }
  return img;
}
