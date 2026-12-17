/**
 * Coarse Z test analysis (pure): photo of the coarse test -> the printer's
 * global Z error and what to change.
 *
 * Works on a backlit photo (the patches peeled and laid on a bright screen in
 * their printed arrangement, front at the bottom) or on a photo of the bed
 * (a camera snapshot; give the corners of the patch block). The photo is
 * rectified on the block's four outer corners. Each patch is looked for in
 * its whole cell (patch + half the gap around it), so a hand-placed patch a
 * few mm off still counts.
 *
 * Per patch, against the two levels of this photo (the plastic: the patches
 * that differ most from the background; the background: the gaps between
 * the cells):
 *   - coverage: share of the patch's area that is plastic. Under 30%: the
 *     patch is MISSING (it never stuck, or peeled and was dragged off); under
 *     75%: PARTIAL. Both are read as too high (the nozzle was too far away);
 *   - gaps: background showing through the plastic (light leaks when backlit,
 *     the plate when on the bed): too high;
 *   - ridges: texture toward "more plastic" (darker backlit, brighter on the
 *     bed): too close.
 * Score > 0 = too high, < 0 = too close (as in the ladder). The offset where
 * the monotone fit of the scores crosses zero is the one that looks right:
 * the nozzle is too close by that much (sign convention of the ladder: a
 * patch at offset o that looks right -> correction +o, + raises the nozzle).
 */
import type { BedMesh } from "@/types/mesh";
import { serializeMesh } from "@/utils/meshParser";
import { drawText, textWidth } from "../annotate";
import { detectQuad, nameCorners } from "../corners";
import { roundTo } from "../deltas";
import { applyHomography, solveHomography, type Point, type SheetCorners } from "../geometry";
import { boxBlur, createImage, luma, type RgbaImage } from "../image";
import { rectify } from "../rectify";
import type { PhotoMode } from "../types";
import { LADDER_DEADBAND, zoneCrossing, type ZoneStatus } from "./analyze";
import type { CoarseLayout, CoarsePatch } from "./coarse";
import type { Rect } from "./layout";

export const COARSE_ANALYSIS_SIZE = 960;
/** Coverage below this: the patch is missing. */
export const COARSE_MISSING_COVERAGE = 0.3;
/** Coverage below this: the patch is partly missing (detached, torn). */
export const COARSE_PARTIAL_COVERAGE = 0.75;
/** Score of a missing patch (clearly too high), and the least score of a partial one. */
export const COARSE_MISSING_SCORE = 3;
export const COARSE_PARTIAL_SCORE = 1;
/** Below this |global correction| (mm), the global Z is fine for the coarse test's resolution. */
export const COARSE_NO_CHANGE = 0.025;
/** A coarse result below this confidence is uncertain (no global change recommended). */
export const COARSE_MIN_CONFIDENCE = 0.25;
/** Auto-detected outline vs the block: opposite edges and the aspect ratio must agree within 15%. */
export const OUTLINE_TOLERANCE = 0.85;

export type CoarsePatchState = "present" | "partial" | "missing";

export interface CoarsePatchScore {
  name: string;
  rank: number;
  offset: number;
  state: CoarsePatchState;
  /** Share of the patch's area covered by plastic (can exceed 1 when it spread). */
  coverage: number;
  /** > 0 too high, < 0 too close. */
  score: number;
  gap: number;
  ridge: number;
  /** Left out of the fit: missing or torn below a patch that reads right or too close (nozzle too close: welded or torn, not "too high"). */
  ignored?: true;
}

export interface CoarseAction {
  /** Global correction, mm (+ raises the nozzle): add to every mesh point, or SET_GCODE_OFFSET Z_ADJUST. */
  correction: number;
  /** The same as a [stepper_z] position_endstop change (raising position_endstop lowers the nozzle), mm. */
  positionEndstopDelta: number;
  /** The correction is a lower bound (the right patch lies beyond the tested range). */
  atLeast: boolean;
  /** Human-readable instructions. */
  text: string;
}

export interface CoarseAnalysis {
  /** Offset that looks right (mm), = the global correction. */
  bestOffset: number;
  status: ZoneStatus;
  /** For out_of_range: which way the true value lies beyond the tested range. */
  direction?: "raise" | "lower";
  confidence: number;
  /** "too_high": the nozzle is too far from the bed; "too_close"; "ok": within the test's resolution. */
  nozzle: "too_high" | "too_close" | "ok" | "unknown";
  action: CoarseAction;
  patches: CoarsePatchScore[];
  corners: SheetCorners;
  cornersSource: "auto" | "manual";
  orientation: { fiducial: number; margin: number; flipped: "none" | "x" | "y" | "xy"; note: string | null };
  /** Plastic vs background contrast of the photo, 0..1 (low: nothing printed was seen). */
  contrast: number;
  /** The input mesh with every point shifted by the correction (when a mesh was given and the result is ok). */
  mesh: string | null;
  suggestion: string | null;
  annotatedPng?: Uint8Array;
}

export interface CoarseAnalyzeInput {
  image: RgbaImage;
  layout: CoarseLayout;
  mode: PhotoMode;
  corners?: SheetCorners;
  /** For automatic corners: clockwise rotation (0/90/180/270) and mirror that put the bed front at the bottom. */
  rotation?: number;
  flip?: boolean;
  mesh?: BedMesh;
  annotate?: boolean;
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
const round2 = (v: number) => Math.round(v * 100) / 100;

/** What the rectified image covers: the block grown by half a gap (every cell), back at the top. */
export function coarseArea(layout: CoarseLayout): Rect {
  const g = layout.params.gap / 2;
  const b = layout.block;
  return { x0: b.x0 - g, y0: b.y0 - g, x1: b.x1 + g, y1: b.y1 + g };
}

/** Image corners of the area, from the corners of the block (the homography extended outward). */
function areaCorners(layout: CoarseLayout, c: SheetCorners): SheetCorners {
  const b = layout.block;
  const h = solveHomography(
    [
      { x: b.x0, y: b.y1 },
      { x: b.x1, y: b.y1 },
      { x: b.x1, y: b.y0 },
      { x: b.x0, y: b.y0 },
    ],
    [c.backLeft, c.backRight, c.frontRight, c.frontLeft],
  );
  if (!h) throw new Error("Degenerate corners: cannot rectify");
  const a = coarseArea(layout);
  return {
    backLeft: applyHomography(h, { x: a.x0, y: a.y1 }),
    backRight: applyHomography(h, { x: a.x1, y: a.y1 }),
    frontRight: applyHomography(h, { x: a.x1, y: a.y0 }),
    frontLeft: applyHomography(h, { x: a.x0, y: a.y0 }),
  };
}

/** Rectified-pixel window of a bed rect. */
function px(layout: CoarseLayout, r: Rect, S: number) {
  const b = coarseArea(layout);
  const u = (x: number) => ((x - b.x0) / (b.x1 - b.x0)) * (S - 1);
  const w = (y: number) => (1 - (y - b.y0) / (b.y1 - b.y0)) * (S - 1);
  return {
    x0: Math.max(0, Math.round(u(r.x0))),
    x1: Math.min(S, Math.round(u(r.x1))),
    y0: Math.max(0, Math.round(w(r.y1))),
    y1: Math.min(S, Math.round(w(r.y0))),
  };
}

function median(v: number[]) {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b);
  return s[s.length >> 1];
}

function windowValues(L: Float32Array, S: number, w: { x0: number; x1: number; y0: number; y1: number }, step = 1) {
  const out: number[] = [];
  for (let y = w.y0; y < w.y1; y += step) for (let x = w.x0; x < w.x1; x += step) out.push(L[y * S + x]);
  return out;
}

const inset = (r: Rect, f: number): Rect => {
  const dx = (r.x1 - r.x0) * f;
  const dy = (r.y1 - r.y0) * f;
  return { x0: r.x0 + dx, x1: r.x1 - dx, y0: r.y0 + dy, y1: r.y1 - dy };
};

/** Plastic and background levels of the rectified block. */
function levels(L: Float32Array, S: number, layout: CoarseLayout) {
  // Background: the gap strips between the cells (inside the block, outside every patch).
  const bgVals: number[] = [];
  const patchPx = layout.patches.map((p) => px(layout, p.rect, S));
  const inPatch = (x: number, y: number) => patchPx.some((w) => x >= w.x0 - 2 && x < w.x1 + 2 && y >= w.y0 - 2 && y < w.y1 + 2);
  for (let y = 0; y < S; y += 3) for (let x = 0; x < S; x += 3) if (!inPatch(x, y)) bgVals.push(L[y * S + x]);
  const bg = median(bgVals);
  // Plastic: the patch centres that differ most from the background (most patches are there).
  const centres = layout.patches.map((p) => median(windowValues(L, S, px(layout, inset(p.rank === 0 ? { ...p.rect, y1: layout.notch.y0 } : p.rect, 0.25), S), 2)));
  const far = Math.max(...centres.map((m) => Math.abs(m - bg)));
  const plastic = median(centres.filter((m) => Math.abs(m - bg) >= 0.5 * far));
  return { bg, plastic };
}

/** Orientation: the notch (rank-0 patch's inner corner) must be background, the rest of that patch plastic. */
const FLIPS = ["none", "x", "y", "xy"] as const;
function flipRect(layout: CoarseLayout, r: Rect, f: (typeof FLIPS)[number]): Rect {
  const b = coarseArea(layout);
  const fx = f === "x" || f === "xy";
  const fy = f === "y" || f === "xy";
  return {
    x0: fx ? b.x0 + b.x1 - r.x1 : r.x0,
    x1: fx ? b.x0 + b.x1 - r.x0 : r.x1,
    y0: fy ? b.y0 + b.y1 - r.y1 : r.y0,
    y1: fy ? b.y0 + b.y1 - r.y0 : r.y1,
  };
}
function flipCorners(c: SheetCorners, f: (typeof FLIPS)[number]): SheetCorners {
  let o = { ...c };
  if (f === "x" || f === "xy") o = { backLeft: o.backRight, backRight: o.backLeft, frontLeft: o.frontRight, frontRight: o.frontLeft };
  if (f === "y" || f === "xy") o = { backLeft: o.frontLeft, backRight: o.frontRight, frontLeft: o.backLeft, frontRight: o.backRight };
  return o;
}

function orientationScores(L: Float32Array, S: number, layout: CoarseLayout, lv: { bg: number; plastic: number }) {
  const p0 = layout.patches[0].rect;
  const n = layout.notch;
  const nIn = inset(n, 0.2);
  // Reference: the front half of the same patch (always printed).
  const ref = inset({ x0: p0.x0, x1: p0.x1, y0: p0.y0, y1: n.y0 }, 0.2);
  const b = (r: Rect) => (median(windowValues(L, S, px(layout, r, S), 2)) - lv.plastic) / (lv.bg - lv.plastic);
  return FLIPS.map((f) => b(flipRect(layout, nIn, f)) - b(flipRect(layout, ref, f)));
}

/** Why the auto-detected outline is not the block (null when it fits): side ratios and aspect within 15%. */
function outlineMismatch(layout: CoarseLayout, c: SheetCorners): string | null {
  const d = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const top = d(c.backLeft, c.backRight);
  const bottom = d(c.frontLeft, c.frontRight);
  const left = d(c.backLeft, c.frontLeft);
  const right = d(c.backRight, c.frontRight);
  const ratio = (a: number, b: number) => Math.min(a, b) / Math.max(a, b);
  const want = (layout.block.x1 - layout.block.x0) / (layout.block.y1 - layout.block.y0);
  const got = (top + bottom) / (left + right);
  if (ratio(top, bottom) < OUTLINE_TOLERANCE) return `front and back edges differ ${Math.round((1 - ratio(top, bottom)) * 100)}%`;
  if (ratio(left, right) < OUTLINE_TOLERANCE) return `left and right edges differ ${Math.round((1 - ratio(left, right)) * 100)}%`;
  if (ratio(got, want) < OUTLINE_TOLERANCE) return `width/height ${got.toFixed(2)}, the block is ${want.toFixed(2)}`;
  return null;
}

/** The rank-0 patch itself (outside its notch) is plastic in this orientation: an empty cell is no fiducial. */
function fiducialPatchPresent(L: Float32Array, S: number, layout: CoarseLayout, lv: { bg: number; plastic: number }, f: (typeof FLIPS)[number]) {
  const p0 = layout.patches[0].rect;
  const ref = inset({ x0: p0.x0, x1: p0.x1, y0: p0.y0, y1: layout.notch.y0 }, 0.2);
  const b = (median(windowValues(L, S, px(layout, flipRect(layout, ref, f), S), 2)) - lv.plastic) / (lv.bg - lv.plastic);
  return b < 0.35;
}

export function analyzeCoarse(input: CoarseAnalyzeInput, encodePng?: (img: RgbaImage) => Uint8Array): CoarseAnalysis {
  const { image, layout, mode } = input;
  let corners: SheetCorners;
  let cornersSource: "auto" | "manual";
  if (input.corners) {
    corners = input.corners;
    cornersSource = "manual";
  } else {
    if (mode !== "backlit") {
      throw new Error(
        "On-bed photos need the corners of the patch block (the outer corners of the four corner patches): pass corners. Automatic corners only work backlit (patches laid on a bright screen).",
      );
    }
    // Close the gaps between patches (in the ~480 px work image) so the block is one blob.
    const blockMm = Math.max(layout.block.x1 - layout.block.x0, layout.block.y1 - layout.block.y0);
    const closeRadius = 2 + Math.ceil(((layout.params.gap / 2) * 480) / blockMm);
    // Every patch-sized blob: whole rows may be missing (far too high), leaving the corners apart.
    const quad = detectQuad(image, "backlit", { closeRadius, keepShare: 0.04 });
    corners = nameCorners(quad, image.width, image.height, input.rotation ?? 0, input.flip ?? false);
    cornersSource = "auto";
  }
  const outline = cornersSource === "auto" ? outlineMismatch(layout, corners) : null;

  const S = COARSE_ANALYSIS_SIZE;
  let rect = rectify(image, areaCorners(layout, corners), S);
  let L = luma(rect);
  let lv = levels(L, S, layout);
  // Orientation from the fiducial; a clearly better flip (180°, mirrored) is applied.
  const os = orientationScores(L, S, layout, lv);
  const order = os.map((v, i) => [v, i] as const).sort((a, b) => b[0] - a[0]);
  let flipped: (typeof FLIPS)[number] = "none";
  let note: string | null = null;
  const fid = (f: number) => os[f] >= 0.5 && os[f] - Math.max(...os.filter((_, i) => i !== f)) >= 0.3 && fiducialPatchPresent(L, S, layout, lv, FLIPS[f]);
  if (order[0][1] !== 0 && fid(order[0][1])) {
    flipped = FLIPS[order[0][1]];
    corners = flipCorners(corners, flipped);
    rect = rectify(image, areaCorners(layout, corners), S);
    L = luma(rect);
    lv = levels(L, S, layout);
    note = `the fiducial (missing inner corner of the front-left, lowest-offset patch) was found ${flipped === "xy" ? "rotated 180°" : `mirrored (${flipped})`}; corrected`;
  }
  const fiducialFound = flipped !== "none" || fid(0);
  if (!fiducialFound) {
    note = "the fiducial (missing inner corner of the front-left, lowest-offset patch) was not clearly found: the orientation is taken as given (front at the bottom)";
  }
  const contrast = Math.min(1, Math.abs(lv.bg - lv.plastic) / Math.max(1, Math.max(lv.bg, lv.plastic)));

  const patches = scorePatches(L, S, layout, lv);
  // A missing or torn patch reads as "too high" only above every patch that reads right or too close:
  // below one, the nozzle was too close (nothing came out, or it welded and tore when peeled).
  const notTooHigh = patches.filter((p) => p.state === "present" && p.score < LADDER_DEADBAND).map((p) => p.offset);
  const lowestRight = notTooHigh.length ? Math.max(...notTooHigh) : -Infinity;
  for (const p of patches) if (p.state !== "present" && p.offset < lowestRight) p.ignored = true;
  const used = patches.filter((p) => !p.ignored);
  const offsets = used.map((p) => p.offset);
  const scores = used.map((p) => p.score);
  const all = layout.patches.map((p) => p.offset);
  const step = (all[all.length - 1] - all[0]) / (all.length - 1);
  let c = used.length >= 3 ? zoneCrossing(offsets, scores, step, LADDER_DEADBAND) : { delta: 0, status: "uncertain" as ZoneStatus, twoSided: false, confidence: 0, residual: 0 };
  const notes: string[] = [];
  if (note) notes.push(note);
  const ignored = patches.filter((p) => p.ignored);
  if (ignored.length)
    notes.push(
      `${ignored.map((p) => p.name).join(", ")} missing or torn below patches that read right or too close: the nozzle may be too CLOSE (nothing came out, or the patch welded to the bed and tore); left out of the fit`,
    );
  // Automatic corners are trusted only when the outline has the block's shape and the fiducial was found:
  // a missing corner patch shrinks the outline, a missing fiducial leaves the orientation open.
  let forceUncertain = false;
  if (outline) {
    forceUncertain = true;
    notes.push(`the outline found in the photo does not match the patch block (${outline}): a corner patch is missing, the photo is rotated, or something else is in view; pass the corners of the block (and rotation)`);
  } else if (cornersSource === "auto" && !fiducialFound) {
    forceUncertain = true;
    notes.push("with automatic corners the orientation must come from the fiducial: pass the corners of the block (front-left = the lowest-offset patch)");
  }
  // Nothing printed seen at all: every patch failed (far too high) or the photo/corners are wrong.
  if (contrast < 0.08) {
    c = { delta: 0, status: "uncertain", twoSided: false, confidence: 0, residual: 0 };
    notes.push("no printed patch was found in the photo (no contrast between the cells and the gaps): check the photo and the corners; if nothing stuck at all, the nozzle is more than " + Math.abs(all[0]).toFixed(2) + " mm too high");
  }
  const cornerMissing = patches.filter((p) => p.rank < 4 && p.state === "missing");
  let confidence = c.confidence;
  if (cornerMissing.length && cornersSource === "auto") {
    confidence = round2(confidence * 0.5);
    notes.push(`corner patch(es) ${cornerMissing.map((p) => p.name).join(", ")} missing: automatic corners may be off; pass the corners of the block if the result looks wrong`);
  }
  const status: ZoneStatus = forceUncertain || confidence < COARSE_MIN_CONFIDENCE ? "uncertain" : c.status;
  const best = status === "uncertain" ? 0 : roundTo(c.delta, 0.005);
  const atLeast = status === "out_of_range";
  const nozzle: CoarseAnalysis["nozzle"] = status === "uncertain" ? "unknown" : Math.abs(best) < COARSE_NO_CHANGE && !atLeast ? "ok" : best < 0 ? "too_high" : "too_close";
  const correction = nozzle === "ok" || nozzle === "unknown" ? 0 : best;
  const sign = (v: number) => (v > 0 ? "+" : "") + v.toFixed(3);
  let text: string;
  if (nozzle === "unknown") text = "No reliable reading: do not change Z from this photo (see the notes); rephotograph, or pass the corners.";
  else if (nozzle === "ok") text = `The global Z is within ±${COARSE_NO_CHANGE} mm (best patch ${sign(best)} mm): no global change; go on with the fine ladder (generate_ladder_test).`;
  else
    text =
      `The nozzle is too ${nozzle === "too_high" ? "HIGH (too far from the bed)" : "CLOSE to the bed"} ${atLeast && Math.abs(best) < 0.005 ? "beyond the tested offsets (widen the range toward " + (nozzle === "too_high" ? "lower" : "higher") + " offsets)" : `by ${atLeast ? "at least " : "about "}${Math.abs(best).toFixed(3)} mm`}. ` +
      `Apply ${sign(correction)} mm globally, one of: [stepper_z] position_endstop ${sign(-correction)} mm (raising position_endstop lowers the nozzle; SAVE/RESTART, then home); ` +
      `or shift every point of the bed mesh by ${sign(correction)} mm (apply_mesh with the returned mesh); or SET_GCODE_OFFSET Z_ADJUST=${correction.toFixed(3)} for a quick check. ` +
      (atLeast
        ? "The right patch lies beyond the tested range: apply this, then run the coarse test again."
        : "Then print the fine ladder (generate_ladder_test) to measure the mesh.");
  let meshOut: string | null = null;
  if (input.mesh && correction !== 0) {
    meshOut = serializeMesh({ ...input.mesh, points: input.mesh.points.map((row) => row.map((v) => Number((v + correction).toFixed(6)))) });
  }
  const missing = patches.filter((p) => p.state !== "present" && !p.ignored);
  if (missing.length) notes.push(`${missing.length} patch(es) missing or detached (read as too high): ${missing.map((p) => `${p.name} ${p.state}`).join(", ")}`);
  const result: CoarseAnalysis = {
    bestOffset: best,
    status,
    // Forced uncertain (outline, fiducial, weak fit): no direction and no confidence to mislead a caller.
    direction: status === "uncertain" ? undefined : c.direction,
    confidence: status === "uncertain" ? 0 : confidence,
    nozzle,
    action: { correction, positionEndstopDelta: round3(-correction) || 0, atLeast, text },
    patches,
    corners,
    cornersSource,
    orientation: { fiducial: round3(os[FLIPS.indexOf(flipped)]), margin: round3(order[0][0] - order[1][0]), flipped, note },
    contrast: round3(contrast),
    mesh: meshOut,
    suggestion: notes.length ? notes.join("; ") + "." : null,
  };
  if (input.annotate !== false && encodePng) result.annotatedPng = encodePng(annotateCoarse(rect, layout, patches, best, status));
  return result;
}

/** Per-patch coverage, gaps and ridges in its cell. */
function scorePatches(L: Float32Array, S: number, layout: CoarseLayout, lv: { bg: number; plastic: number }): CoarsePatchScore[] {
  const N = S * S;
  const span = lv.bg - lv.plastic; // > 0 backlit (screen brighter), < 0 on the bed when the plastic is brighter
  const area = coarseArea(layout);
  const pxPerMm = (S - 1) / Math.max(area.x1 - area.x0, area.y1 - area.y0);
  // b: 0 = plastic level, 1 = background level.
  const B = new Float32Array(N);
  for (let i = 0; i < N; i++) B[i] = Math.abs(span) > 1e-6 ? (L[i] - lv.plastic) / span : 0;
  // Presence: blurred over ~0.8 mm, so light leaks inside a patch do not count as missing.
  const Bb = boxBlur(B, S, S, Math.max(1, Math.round(0.8 * pxPerMm)));
  const present = new Float32Array(N);
  for (let i = 0; i < N; i++) present[i] = Bb[i] < 0.5 ? 1 : 0;
  // Interior: 1 mm inside the present region (edges are blurry and smeared).
  const inner = boxBlur(present, S, S, Math.max(1, Math.round(1 * pxPerMm)));
  // Texture toward "more plastic" (P = -b): mid scale minus local background, light leaks clipped.
  const P = new Float32Array(N);
  for (let i = 0; i < N; i++) P[i] = -Math.min(B[i], 0.35);
  const mask = new Float32Array(N);
  for (let i = 0; i < N; i++) mask[i] = inner[i] > 0.99 ? 1 : 0;
  const masked = (r: number) => {
    const num = boxBlur(P.map((v, i) => v * mask[i]), S, S, r);
    const den = boxBlur(mask, S, S, r);
    for (let i = 0; i < N; i++) num[i] = den[i] > 1e-6 ? num[i] / den[i] : P[i];
    return num;
  };
  const mid = masked(Math.max(1, Math.round(0.6 * pxPerMm)));
  const bgP = masked(Math.max(3, Math.round(4.8 * pxPerMm)));
  // Texture in % of the plastic level (the ladder's units: span × b / plastic).
  const unit = (Math.abs(span) / Math.max(1, lv.plastic)) * 100;
  const raw = layout.patches.map((p) => {
    const cell = px(layout, p.cell, S);
    const mm2 = layout.patches[0] === p ? (p.rect.x1 - p.rect.x0) * (p.rect.y1 - p.rect.y0) - (layout.notch.x1 - layout.notch.x0) * (layout.notch.y1 - layout.notch.y0) : (p.rect.x1 - p.rect.x0) * (p.rect.y1 - p.rect.y0);
    const pxArea = mm2 * ((S - 1) / (area.x1 - area.x0)) * ((S - 1) / (area.y1 - area.y0));
    let cov = 0;
    let n = 0;
    let speck = 0;
    let mid2 = 0;
    for (let y = cell.y0; y < cell.y1; y++) {
      for (let x = cell.x0; x < cell.x1; x++) {
        const i = y * S + x;
        cov += present[i];
        if (!mask[i]) continue;
        n++;
        if (B[i] > 0.45) speck++;
        const d = (mid[i] - bgP[i]) * unit;
        if (d > 0) mid2 += d * d;
      }
    }
    return { coverage: cov / Math.max(1, pxArea), speck: n ? (100 * speck) / n : 0, mid: n ? Math.sqrt(mid2 / n) : 0, n };
  });
  // Self-calibrated "no ridge" baseline as in the ladder: patches with a few leaks have no ridges.
  const smooth = raw.filter((f) => f.coverage >= COARSE_PARTIAL_COVERAGE && f.speck >= 0.3 && f.speck <= 5).map((f) => f.mid);
  const base = smooth.length >= 2 ? Math.min(0.9, median(smooth) + 0.1) : 0.9;
  return layout.patches.map((p: CoarsePatch, idx) => {
    const f = raw[idx];
    const state: CoarsePatchState = f.coverage < COARSE_MISSING_COVERAGE || f.n === 0 ? "missing" : f.coverage < COARSE_PARTIAL_COVERAGE ? "partial" : "present";
    const gap = Math.max(0, f.speck - 0.3) / 3;
    const ridge = Math.max(0, f.mid - base - 0.2) / 0.8;
    let score = gap - ridge;
    if (state === "missing") score = COARSE_MISSING_SCORE;
    else if (state === "partial") score = Math.max(score, COARSE_PARTIAL_SCORE);
    return { name: p.name, rank: p.rank, offset: p.offset, state, coverage: round3(f.coverage), score: round3(Math.min(COARSE_MISSING_SCORE, score)), gap: round3(gap), ridge: round3(ridge) };
  });
}

type Rgb = [number, number, number];
function blend(img: RgbaImage, x: number, y: number, c: Rgb, a: number) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  for (let k = 0; k < 3; k++) img.data[o + k] = img.data[o + k] * (1 - a) + c[k] * a;
}

/** Rectified block with every cell outlined (blue too high, orange too close, green right, red missing) and its offset. */
export function annotateCoarse(rect: RgbaImage, layout: CoarseLayout, patches: CoarsePatchScore[], best: number, status: ZoneStatus): RgbaImage {
  // The best offset is written bottom-left ("<" / ">": beyond the tested range; "--": no reading).
  const S = rect.width;
  const out = createImage(S, S);
  out.data.set(rect.data);
  for (const p of patches) {
    const lp = layout.patches.find((q) => q.name === p.name)!;
    const w = px(layout, lp.cell, S);
    const col: Rgb = p.state === "missing" ? [230, 40, 40] : Math.abs(p.score) < LADDER_DEADBAND ? [60, 190, 90] : p.score > 0 ? [40, 110, 235] : [235, 90, 40];
    for (let t = 0; t < 4; t++) {
      for (let x = w.x0; x < w.x1; x++) {
        blend(out, x, w.y0 + t, col, 0.9);
        blend(out, x, w.y1 - 1 - t, col, 0.9);
      }
      for (let y = w.y0; y < w.y1; y++) {
        blend(out, w.x0 + t, y, col, 0.9);
        blend(out, w.x1 - 1 - t, y, col, 0.9);
      }
    }
    const label = (p.offset > 0 ? "+" : "") + p.offset.toFixed(2).replace(/^(-?)0\./, "$1.");
    const tx = Math.round((w.x0 + w.x1) / 2 - textWidth(label, 2) / 2);
    const ty = w.y0 + 8;
    for (let y = ty - 3; y < ty + 13; y++) for (let x = tx - 3; x < tx + textWidth(label, 2) + 3; x++) blend(out, x, y, [0, 0, 0], 0.55);
    drawText(out, label, tx, ty, 2, col);
  }
  // The annotation font has digits, + - . < > and a few letters only.
  const head = status === "uncertain" ? "--" : `${status === "out_of_range" ? (best < 0 ? "<" : ">") : ""}${(best > 0 ? "+" : "") + best.toFixed(3)}`;
  drawText(out, head, 8, S - 22, 3, [255, 210, 80], false);
  return out;
}
