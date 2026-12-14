/**
 * Turn per-cell image features into a signed "badness" score and a class.
 *
 *   score > 0  -> too close (thick/opaque ridges, ploughing)  -> raise nozzle
 *   score < 0  -> too high (gaps, light leaks, bare bed, peeling) -> lower nozzle
 *   |score| small -> OK (thin, uniform, slightly translucent)
 *
 * Roughly, |score| = 1 is a clearly bad cell. The heuristics were tuned on the
 * owner's labelled photos (tests/fixtures, see tests/classify.test.ts).
 */
import type { CellFeatures } from "./features";
import type { CellClass, CellResult, Classification, PhotoMode } from "./types";

/** |score| at or above this is classified as bad. */
export const CLASS_THRESHOLD = 0.3;

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

/** Raw evidence for "too high" (gap) and "too close" (ridge), both >= 0. */
export function evidence(f: CellFeatures, mode: PhotoMode): { gap: number; ridge: number } {
  if (mode === "backlit") {
    // Gaps let the white screen shine through: bright / iridescent specks.
    const gap = f.speck / 3;
    // Ridges: darker periodic bands -> mid-frequency energy that isn't explained by specks.
    const ridge = Math.max(0, f.mid - 0.9 - 0.4 * f.speck) / 0.8;
    return { gap, ridge };
  }
  // On-bed: gaps/peeling expose the warm, dark PEI plate in blobs (bare / hole
  // ratio is high); in ploughed areas dark pixels are mostly ridge shadows.
  const bareShare = clamp((f.bare / (f.hole + 1) - 0.3) / 0.4, 0, 1);
  const gap = (f.bare * bareShare) / 2;
  // Thick cream ridges: strong mid-frequency relief plus bright crests.
  const ridgeRaw = Math.max(0, (f.mid - 3) / 2 + (f.speck - 5) / 6);
  const ridge = ridgeRaw * (1 - clamp(gap, 0, 1));
  return { gap, ridge };
}

/**
 * A mesh point controls the nozzle height over roughly ±1 grid spacing, so a
 * point's score blends its own cell with its neighbours (edge neighbours weigh
 * twice the diagonal ones). Applied twice, i.e. an effective 5×5 kernel: real
 * bed deviations are smooth, so isolated visual noise is damped and regional
 * problems that are only partly visible still get flagged.
 */
function neighbourBlend(grid: number[][], own: number): number[][] {
  const rows = grid.length;
  const cols = grid[0].length;
  return grid.map((row, r) =>
    row.map((v, c) => {
      let acc = 0;
      let wsum = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const rr = r + dr;
          const cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
          const w = dr && dc ? 1 : 2;
          acc += grid[rr][cc] * w;
          wsum += w;
        }
      }
      return own * v + (1 - own) * (wsum ? acc / wsum : v);
    }),
  );
}

export function classifyFeatures(features: CellFeatures[][], mode: PhotoMode): Classification {
  const rows = features.length;
  const cols = features[0].length;
  const ev = features.map((row) => row.map((f) => evidence(f, mode)));
  const smooth = (g: number[][]) => neighbourBlend(neighbourBlend(g, 0.6), 0.6);
  const gap = smooth(ev.map((r) => r.map((e) => e.gap)));
  const ridge = smooth(ev.map((r) => r.map((e) => e.ridge)));
  const cells: CellResult[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: CellResult[] = [];
    for (let c = 0; c < cols; c++) {
      const g = gap[r][c];
      const k = ridge[r][c];
      const score = k - g;
      let cls: CellClass = "ok";
      if (Math.max(g, k) >= CLASS_THRESHOLD) cls = g >= k ? "too_high" : "too_close";
      const strength = Math.max(g, k);
      // Confidence: distance from the decision threshold, and how one-sided the evidence is.
      const margin = cls === "ok" ? 1 - strength / CLASS_THRESHOLD : Math.min(1, (strength - CLASS_THRESHOLD) / 1.0 + 0.4);
      const purity = cls === "ok" ? 1 : Math.abs(g - k) / Math.max(1e-6, g + k);
      const f = features[r][c];
      row.push({
        row: r,
        col: c,
        cls,
        confidence: Math.round(clamp(margin * (0.5 + 0.5 * purity), 0.05, 1) * 100) / 100,
        score: Math.round(score * 1000) / 1000,
        features: {
          gap: Math.round(g * 1000) / 1000,
          ridge: Math.round(k * 1000) / 1000,
          ...Object.fromEntries(Object.entries(f).map(([key, v]) => [key, Math.round(v * 100) / 100])),
        },
      });
    }
    cells.push(row);
  }
  return { rows, cols, mode, cells };
}
