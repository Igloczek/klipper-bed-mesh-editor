/**
 * Iteration history (pure part). The server persists a `Session` as one JSON
 * file per session; here we only build records and learn from them.
 */
import type { ProbeOffsetRecord } from "./probe";
import type { BedMesh } from "@/types/mesh";
import type { SheetCorners } from "./geometry";
import type { LadderParams } from "./ladder/layout";
import type { CellClass, CorrectResult, PhotoMode } from "./types";

export interface IterationRecord {
  index: number;
  timestamp: string;
  mode: PhotoMode;
  /** Mesh block that was loaded when the photographed sheet was printed. */
  inputMesh: string;
  /** Stored photo, relative to the session file's directory. */
  photo: string;
  corners: SheetCorners;
  rotation: number;
  flip: boolean;
  /** [row][col] class, confidence and signed badness score. */
  cells: { cls: CellClass; confidence: number; score: number }[][];
  deltas: number[][];
  outputMesh: string;
  mmPerUnit: number;
  /** Where mmPerUnit came from; only "calibrated" values are reused by later runs ("ladder": measured by a ladder print). */
  mmPerUnitSource?: "default" | "user" | "calibrated" | "ladder";
  /** SHA-256 of the photo bytes; a re-run on the same photo + mesh replaces the iteration. */
  photoHash?: string;
}

/** One analysed ladder photo (see src/core/ladder). */
export interface LadderRecord {
  index: number;
  timestamp: string;
  /** Mesh loaded when the ladder was printed. */
  inputMesh: string;
  outputMesh: string;
  photo: string;
  photoHash: string;
  corners: SheetCorners;
  params: LadderParams;
  /** Per zone: delta at the centre, in-zone gradient (mm/mm) and the patch scores (layout order). */
  zones: { zx: number; zy: number; delta: number; gx: number; gy: number; status: string; direction?: string; confidence: number; scores: number[] }[];
  deltas: number[][];
  /** mm per uniform-sheet badness unit measured from the ladder's strips, or null. */
  mmPerUnit: number | null;
}

export interface Session {
  name: string;
  created: string;
  iterations: IterationRecord[];
  /** Ladder-test results (v1.1+). */
  ladders?: LadderRecord[];
  /** Probe pre-step (v1.5+): the probe↔mesh offset history and the merges. */
  probe?: { offsets: ProbeOffsetRecord[]; runs?: ProbeRunRecord[] };
}

/** One merge_probe run, kept for comparing sessions. */
export interface ProbeRunRecord {
  timestamp: string;
  offset: number;
  offsetSource: "explicit" | "session";
  gate: { range: number; stdev: number } | null;
  points: { x: number; y: number; z: number }[];
  status: "ok" | "refused";
  reason?: string;
  globalCorrection: number;
  model: string;
  fitRms: number;
}

/**
 * Latest calibrated mm/unit: from a uniform-sheet iteration (as in v1.0), or
 * from a ladder — ladders are analysed backlit, so their value only applies to
 * backlit corrections.
 */
export function sessionMmPerUnit(session: Session | null, mode: PhotoMode): { value: number; source: "calibrated" | "ladder" } | null {
  if (!session) return null;
  const it = [...session.iterations].reverse().find((i) => i.mmPerUnitSource === "calibrated");
  const ld = mode === "backlit" ? [...(session.ladders ?? [])].reverse().find((l) => l.mmPerUnit !== null) : undefined;
  if (it && (!ld || it.timestamp >= ld.timestamp)) return { value: it.mmPerUnit, source: "calibrated" };
  if (ld && ld.mmPerUnit !== null) return { value: ld.mmPerUnit, source: "ladder" };
  return null;
}

export function makeIteration(
  session: Session,
  args: {
    timestamp: string;
    inputMesh: string;
    photo: string;
    rotation: number;
    flip: boolean;
    result: CorrectResult;
    mmPerUnitSource?: IterationRecord["mmPerUnitSource"];
    photoHash?: string;
  },
): IterationRecord {
  const { result } = args;
  return {
    index: session.iterations.length + 1,
    timestamp: args.timestamp,
    mode: result.classification.mode,
    inputMesh: args.inputMesh,
    photo: args.photo,
    corners: result.corners,
    rotation: args.rotation,
    flip: args.flip,
    cells: result.classification.cells.map((row) =>
      row.map((c) => ({ cls: c.cls, confidence: c.confidence, score: c.score })),
    ),
    deltas: result.deltas,
    outputMesh: result.mesh,
    mmPerUnit: result.options.mmPerUnit,
    mmPerUnitSource: args.mmPerUnitSource,
    photoHash: args.photoHash,
  };
}

export interface CellChange {
  row: number;
  col: number;
  prevScore: number;
  /** Z change actually applied between the two prints (this input mesh − previous input mesh). */
  applied: number;
  score: number;
  /** True when |score| shrank. */
  improved: boolean;
}

export interface Comparison {
  previousIndex: number;
  cells: CellChange[];
  improved: number;
  worsened: number;
  /** Least-squares mm per badness unit, if enough evidence. */
  mmPerUnit: number | null;
  samples: number;
}

/**
 * Compare a new classification against the previous iteration. The applied
 * correction is measured from the meshes themselves (current input − previous
 * input), so it is right even if the user edited deltas by hand.
 */
export function compareWithPrevious(
  prev: IterationRecord,
  prevMesh: BedMesh,
  curMesh: BedMesh,
  scores: number[][],
  mode: PhotoMode,
): Comparison | null {
  if (prev.mode !== mode) return null;
  if (prevMesh.points.length !== curMesh.points.length || prev.cells.length !== scores.length) return null;
  const cells: CellChange[] = [];
  let num = 0;
  let den = 0;
  let samples = 0;
  for (let r = 0; r < scores.length; r++) {
    for (let c = 0; c < scores[r].length; c++) {
      const prevScore = prev.cells[r]?.[c]?.score ?? 0;
      const applied = Number(((curMesh.points[r]?.[c] ?? 0) - (prevMesh.points[r]?.[c] ?? 0)).toFixed(6));
      const score = scores[r][c];
      cells.push({ row: r, col: c, prevScore, applied, score, improved: Math.abs(score) < Math.abs(prevScore) });
      // Model: score_now ≈ score_prev − applied / m  ->  m ≈ applied / (score_prev − score_now)
      const ds = prevScore - score;
      if (Math.abs(applied) >= 0.01 && Math.abs(prevScore) >= 0.3 && Math.sign(applied) === Math.sign(prevScore) && Math.sign(ds) === Math.sign(applied)) {
        num += applied * ds;
        den += ds * ds;
        samples++;
      }
    }
  }
  const moved = cells.filter((c) => Math.abs(c.prevScore) >= 0.3);
  const mmPerUnit = samples >= 6 && den > 0 ? Math.min(0.1, Math.max(0.01, num / den)) : null;
  return {
    previousIndex: prev.index,
    cells,
    improved: moved.filter((c) => c.improved).length,
    worsened: moved.filter((c) => !c.improved).length,
    mmPerUnit: mmPerUnit === null ? null : Number(mmPerUnit.toFixed(4)),
    samples,
  };
}
