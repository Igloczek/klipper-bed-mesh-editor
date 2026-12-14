/** Client for the local app's API (`server/web.ts`). Only available when the UI is served by the local binary. */
import type { SheetCorners } from "@/core/geometry";
import type { CellClass, PhotoMode } from "@/core/types";

export interface CorrectionResponse {
  mesh: string;
  meshName: string;
  deltas: number[][];
  summary: { ok: number; tooClose: number; tooHigh: number; maxRaise: number; maxLower: number };
  corners: SheetCorners;
  cornersSource: "auto" | "manual";
  options: { maxDelta: number; mmPerUnit: number; step: number; smoothing: number };
  mmPerUnitSource: "default" | "user" | "calibrated";
  annotatedImagePath: string;
  annotatedPng: string;
  session?: { name: string; iteration: number; file: string };
  comparison: null | {
    previousIteration: number;
    improved: number;
    worsened: number;
    calibratedMmPerUnit: number | null;
    samples: number;
  };
  cells: { cls: CellClass; confidence: number; score: number }[][];
}

async function call<T>(path: string, form: FormData): Promise<T> {
  const res = await fetch(path, { method: "POST", body: form });
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as T;
}

export async function localApiAvailable(): Promise<boolean> {
  try {
    const res = await fetch("/api/info");
    return res.ok && !!(await res.json()).local;
  } catch {
    return false;
  }
}

export interface PhotoParams {
  image: File;
  mode: PhotoMode;
  rotation: number;
  flip: boolean;
}

function photoForm(p: PhotoParams) {
  const form = new FormData();
  form.append("image", p.image);
  form.append("mode", p.mode);
  form.append("rotation", String(p.rotation));
  form.append("flip", String(p.flip));
  return form;
}

export function detectCorners(p: PhotoParams) {
  return call<{ corners: SheetCorners; width: number; height: number }>("/api/detect-corners", photoForm(p));
}

export function correct(p: PhotoParams & { mesh: string; corners: SheetCorners | null; session: string; maxDelta?: number }) {
  const form = photoForm(p);
  form.append("mesh", p.mesh);
  if (p.corners) form.append("corners", JSON.stringify(p.corners));
  if (p.session) form.append("session", p.session);
  if (p.maxDelta !== undefined) form.append("maxDelta", String(p.maxDelta));
  return call<CorrectionResponse>("/api/correct", form);
}

// ---- ladder test (types are structural copies; the UI must not import src/core/ladder/analyze)

/** The layout JSON from generate (opaque to the UI apart from a few fields). */
export interface LadderLayoutJson {
  kind: "klipper-bed-mesh-ladder";
  version: number;
  params: { bedX: number; bedY: number; zonesX: number; zonesY: number; offsets: number[]; layerHeight: number };
  patch: number;
  patches: unknown[];
  frame?: unknown;
  [k: string]: unknown;
}

export interface LadderGenerateParams {
  bedX: number;
  bedY: number;
  zonesX?: number;
  zonesY?: number;
  offsets?: number[];
  patchSize?: number;
  /** Binding frame (outer band + layer-2 lattice at offset 0) so the sheet peels in one piece. Default true. */
  frame?: boolean;
}

export async function ladderGenerate(p: LadderGenerateParams): Promise<{ layout: LadderLayoutJson; threemf: string }> {
  const res = await fetch("/api/ladder/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(p),
  });
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export interface LadderPrepareResponse {
  gcode: string;
  format: "exclude_object" | "comment";
  objects: { name: string; offset: number; segments: number }[];
  inserted: number;
  lift: number;
  maxAbsOffset: number;
}

export function ladderPrepare(gcode: File, layout: LadderLayoutJson) {
  const form = new FormData();
  form.append("gcode", gcode);
  form.append("layout", JSON.stringify(layout));
  return call<LadderPrepareResponse>("/api/ladder/prepare", form);
}

export interface LadderZoneJson {
  zx: number;
  zy: number;
  delta: number;
  status: "ok" | "out_of_range" | "uncertain";
  direction?: "raise" | "lower";
  edge?: "raise" | "lower";
  confidence: number;
  residual: number;
  gx: number;
  gy: number;
  gradientFitted: boolean;
}

export interface LadderAnalyzeResponse {
  mesh: string;
  meshName: string;
  deltas: number[][];
  summary: { zones: number; ok: number; outOfRange: number; uncertain: number; maxRaise: number; maxLower: number };
  suggestion: string | null;
  mmPerUnit: number | null;
  orientation: { score: number; margin: number; agreesWithCorners: boolean };
  options: { maxDelta: number };
  session?: { name: string; ladder: number; file: string };
  zones: LadderZoneJson[];
  annotatedPng: string;
}

export function ladderAnalyze(p: { image: File; layout: LadderLayoutJson; mesh: string; session: string; maxDelta?: number }) {
  const form = new FormData();
  form.append("image", p.image);
  form.append("layout", JSON.stringify(p.layout));
  form.append("mesh", p.mesh);
  if (p.session) form.append("session", p.session);
  if (p.maxDelta !== undefined) form.append("maxDelta", String(p.maxDelta));
  return call<LadderAnalyzeResponse>("/api/ladder/analyze", form);
}
