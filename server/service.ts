/**
 * Shared "correct + remember" service used by both the MCP server and the
 * local web server. All filesystem side effects live here, not in src/core.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyse, finishCorrection, parseMeshText, validateCorners } from "@/core/correct";
import { detectCorners } from "@/core/corners";
import { compareWithPrevious, makeIteration, sessionMmPerUnit, type Comparison, type Session } from "@/core/history";
import { decodeImage } from "@/core/image";
import { DEFAULT_CORRECTION, type CorrectResult, type CorrectionOptions, type PhotoMode } from "@/core/types";
import type { SheetCorners } from "@/core/geometry";
import { loadSession, sanitizeSessionName, saveSession, writeSessionFile } from "./historyStore";

export interface CorrectionRequest {
  meshText: string;
  image: Uint8Array;
  mode: PhotoMode;
  corners?: SheetCorners;
  rotation?: number;
  flip?: boolean;
  session?: string;
  options?: Partial<CorrectionOptions>;
}

export interface CorrectionResponse {
  result: CorrectResult;
  annotatedPath: string;
  comparison: Comparison | null;
  /** Where mmPerUnit came from ("ladder": measured by a ladder print in this session). */
  mmPerUnitSource: "default" | "user" | "calibrated" | "ladder";
  session?: { name: string; iteration: number; file: string };
}

/** Reject options that would defeat the conservative limits (e.g. a negative maxDelta breaks the clamp). */
export function sanitizeOptions(o: Partial<CorrectionOptions> = {}): Partial<CorrectionOptions> {
  const out: Partial<CorrectionOptions> = {};
  const check = (k: keyof CorrectionOptions, lo: number, hi: number, loInclusive = false) => {
    const val = o[k];
    if (val === undefined || val === null) return;
    if (typeof val !== "number" || !Number.isFinite(val) || (loInclusive ? val < lo : val <= lo) || val > hi) {
      throw new Error(`${k} must be a number in ${loInclusive ? "[" : "("}${lo}, ${hi}]`);
    }
    out[k] = val;
  };
  check("maxDelta", 0, DEFAULT_CORRECTION.maxDelta);
  check("mmPerUnit", 0, 0.2);
  check("step", 0, 0.05);
  check("smoothing", 0, 1, true);
  return out;
}

function sha256(bytes: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function imageExt(bytes: Uint8Array) {
  return bytes[0] === 0x89 ? "png" : "jpg";
}

export async function runCorrection(req: CorrectionRequest): Promise<CorrectionResponse> {
  const mesh = parseMeshText(req.meshText);
  const userOpts = sanitizeOptions(req.options);
  const photoHash = sha256(req.image);
  const img = decodeImage(req.image);
  const rotation = req.rotation ?? 0;
  const flip = req.flip ?? false;
  let corners: SheetCorners;
  let cornersSource: "auto" | "manual" = "auto";
  if (req.corners) {
    validateCorners(req.corners, img);
    corners = req.corners;
    cornersSource = "manual";
  } else {
    corners = detectCorners(img, req.mode, rotation, flip);
  }
  const classification = analyse(img, mesh, req.mode, corners);

  const sessionName = req.session ? sanitizeSessionName(req.session) : undefined;
  let session: Session | null = null;
  let comparison: Comparison | null = null;
  if (sessionName) {
    session = (await loadSession(sessionName)) ?? { name: sessionName, created: new Date().toISOString(), iterations: [] };
    // Re-analysing the same photo of the same mesh (e.g. after fixing corners)
    // replaces that iteration instead of adding a new one.
    const last = session.iterations.at(-1);
    if (last && last.photoHash === photoHash && last.inputMesh === req.meshText) session.iterations.pop();
    const prev = session.iterations.at(-1);
    if (prev) {
      const scores = classification.cells.map((r) => r.map((c) => c.score));
      comparison = compareWithPrevious(prev, parseMeshText(prev.inputMesh), mesh, scores, req.mode);
    }
  }

  const opts: CorrectionOptions = { ...DEFAULT_CORRECTION, ...userOpts };
  let mmPerUnitSource: CorrectionResponse["mmPerUnitSource"] = userOpts.mmPerUnit !== undefined ? "user" : "default";
  if (mmPerUnitSource === "default") {
    // Prefer this comparison's calibration, else the session's latest
    // calibration (a calibrated iteration or a ladder measurement).
    const known = comparison?.mmPerUnit ? { value: comparison.mmPerUnit, source: "calibrated" as const } : sessionMmPerUnit(session, req.mode);
    if (known) {
      opts.mmPerUnit = known.value;
      mmPerUnitSource = known.source;
    }
  }
  const result = finishCorrection(img, mesh, corners, cornersSource, classification, opts);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const tmp = join(tmpdir(), "klipper-bed-mesh");
  await mkdir(tmp, { recursive: true });
  const annotatedPath = join(tmp, `annotated-${stamp}.png`);
  await writeFile(annotatedPath, result.annotatedPng);

  let sessionInfo: CorrectionResponse["session"];
  if (session && sessionName) {
    const index = session.iterations.length + 1;
    const photo = `iter-${String(index).padStart(3, "0")}-photo.${imageExt(req.image)}`;
    await writeSessionFile(sessionName, photo, req.image);
    await writeSessionFile(sessionName, `iter-${String(index).padStart(3, "0")}-annotated.png`, result.annotatedPng);
    session.iterations.push(
      makeIteration(session, {
        timestamp: new Date().toISOString(),
        inputMesh: req.meshText,
        photo,
        rotation,
        flip,
        result,
        mmPerUnitSource,
        photoHash,
      }),
    );
    const file = await saveSession(session);
    sessionInfo = { name: sessionName, iteration: index, file };
  }
  return { result, annotatedPath, comparison, mmPerUnitSource, session: sessionInfo };
}

/** Compact JSON-friendly view of a correction (no PNG bytes). */
export function describeCorrection(res: CorrectionResponse) {
  const { result } = res;
  return {
    mesh: result.mesh,
    meshName: result.meshName,
    deltas: result.deltas,
    summary: result.summary,
    corners: result.corners,
    cornersSource: result.cornersSource,
    options: result.options,
    mmPerUnitSource: res.mmPerUnitSource,
    annotatedImagePath: res.annotatedPath,
    session: res.session,
    comparison: res.comparison && {
      previousIteration: res.comparison.previousIndex,
      improved: res.comparison.improved,
      worsened: res.comparison.worsened,
      calibratedMmPerUnit: res.comparison.mmPerUnit,
      samples: res.comparison.samples,
    },
    cells: result.classification.cells.map((row) =>
      row.map((c) => ({ cls: c.cls, confidence: c.confidence, score: c.score })),
    ),
  };
}
