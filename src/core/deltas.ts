import type { BedMesh } from "@/types/mesh";
import type { Classification, CorrectionOptions } from "./types";

export function roundTo(v: number, step: number): number {
  const r = Math.round(v / step) * step;
  // Kill float noise like 0.015000000000000001 and negative zero.
  const out = Number(r.toFixed(6));
  return out === 0 ? 0 : out;
}

/**
 * Classification -> per-point Z deltas (mm, positive raises the nozzle).
 * OK cells start at 0, bad cells at score × mmPerUnit; the field is then
 * smoothed over neighbours, clamped to ±maxDelta and rounded to `step`.
 */
export function computeDeltas(cls: Classification, opts: CorrectionOptions): number[][] {
  const { rows, cols } = cls;
  const raw = cls.cells.map((row) => row.map((c) => (c.cls === "ok" ? 0 : c.score * opts.mmPerUnit)));
  const sm = raw.map((row, r) =>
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
          acc += raw[rr][cc] * w;
          wsum += w;
        }
      }
      const nb = wsum ? acc / wsum : v;
      return (1 - opts.smoothing) * v + opts.smoothing * nb;
    }),
  );
  return sm.map((row) => row.map((v) => roundTo(Math.max(-opts.maxDelta, Math.min(opts.maxDelta, v)), opts.step)));
}

export function applyDeltas(mesh: BedMesh, deltas: number[][]): BedMesh {
  if (deltas.length !== mesh.points.length || deltas.some((row, r) => row.length !== mesh.points[r].length)) {
    throw new Error(
      `Delta grid ${deltas.length}x${deltas[0]?.length ?? 0} does not match mesh ${mesh.points.length}x${mesh.points[0]?.length ?? 0}`,
    );
  }
  return {
    ...mesh,
    points: mesh.points.map((row, r) => row.map((v, c) => Number((v + deltas[r][c]).toFixed(6)))),
  };
}
