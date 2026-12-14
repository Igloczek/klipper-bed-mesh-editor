import type { SheetCorners } from "./geometry";

/** backlit: peeled sheet against a white screen. on-bed: sheet still on the PEI plate. */
export type PhotoMode = "backlit" | "on-bed";

/**
 * ok: uniformly thin, slightly translucent layer.
 * too_close: thick, opaque, ridged/ploughed -> raise nozzle (positive delta).
 * too_high: gaps, light leaks, unfused strands, peeling -> lower nozzle (negative delta).
 */
export type CellClass = "ok" | "too_close" | "too_high";

export interface CellResult {
  row: number;
  col: number;
  cls: CellClass;
  /** 0..1 */
  confidence: number;
  /**
   * Signed severity in "badness units": >0 too close (needs raise), <0 too high
   * (needs lower), ~0 OK. Roughly 1.0 = a clearly bad cell.
   */
  score: number;
  /** Raw features, for debugging/calibration. */
  features: Record<string, number>;
}

export interface Classification {
  rows: number;
  cols: number;
  mode: PhotoMode;
  /** [row][col], row 0 = front of the bed. */
  cells: CellResult[][];
}

export interface CorrectionOptions {
  /** Max |delta| per iteration in mm. */
  maxDelta: number;
  /** mm of correction per unit of badness score. */
  mmPerUnit: number;
  /** Rounding step in mm. */
  step: number;
  /** 0..1, weight of the neighbourhood when smoothing. */
  smoothing: number;
}

export const DEFAULT_CORRECTION: CorrectionOptions = {
  maxDelta: 0.1,
  mmPerUnit: 0.02,
  step: 0.005,
  smoothing: 0.5,
};

export interface CorrectInput {
  meshText: string;
  image: Uint8Array;
  mode: PhotoMode;
  /** Manual corners in original-image pixels; skips auto-detection. */
  corners?: SheetCorners;
  /** Clockwise degrees (0/90/180/270) that put the bed's front edge at the bottom of the photo. */
  rotation?: number;
  /** Mirror left/right (e.g. sheet photographed from its underside). */
  flip?: boolean;
  options?: Partial<CorrectionOptions>;
}

export interface CorrectResult {
  mesh: string;
  meshName: string;
  deltas: number[][];
  classification: Classification;
  corners: SheetCorners;
  cornersSource: "auto" | "manual";
  /** PNG bytes of the rectified sheet with grid and colour-coded cells. */
  annotatedPng: Uint8Array;
  summary: { ok: number; tooClose: number; tooHigh: number; maxRaise: number; maxLower: number };
  options: CorrectionOptions;
}
