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
