/**
 * Coarse Z test analysis (pure): photo of the coarse test -> the printer's
 * global Z error and what to change.
 *
 * Works on a backlit photo (the peeled sheet held against a bright screen,
 * front edge down; corners found automatically) or on a sharp top-down photo
 * of the bed (give the corners of the patch block). The photo is rectified on
 * the block's four outer corners. Each patch is looked for in its whole cell.
 *
 * Per patch:
 *   - coverage: share of the patch's area that is plastic. Under 30%: the
 *     patch is MISSING (it never stuck, or peeled and was dragged off); under
 *     75%: PARTIAL;
 *   - line texture: band-pass energy across the extrusion lines (they run
 *     along X), against the same along the lines. Too high = separated lines,
 *     too close = squish ridges/grooves, right = the smoothest.
 * The offset that looks right is the minimum of a unimodal fit of the texture
 * over the offsets (missing/torn patches above it count as rougher than any);
 * sign convention of the ladder: a patch at offset o that looks right ->
 * correction +o (+ raises the nozzle).
 *
 * Calibrated on the first real print (tests/fixtures/coarse1-*): a phone
 * photo read right (too high by ~0.12), a printer camera snapshot at ~2.4 px/mm on the block
 * had been read as "too close by 0.17" by v1.4.0's brightness ridge/gap score
 * (PEI sparkle looks like ridges) and is now refused. No reading is given when
 * the lines are not resolved or the texture is not line-shaped, when a texture
 * window holds an edge (corners off), a patch is missing between printed ones,
 * the result hangs on one patch (leave-one-out), or a "too high" answer rests
 * on a smoothest patch that is not solid plastic (a thin too-close film).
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
import { isotonic, LADDER_DEADBAND, type ZoneStatus } from "./analyze";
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
/**
 * Line texture (the patches' extrusion lines run along X): a too-high patch shows separated lines,
 * a too-close one squish ridges/grooves, the right one is the smoothest. Lines are only visible when
 * the photo resolves them (~0.45 mm pitch: at least this many photo pixels per mm) ...
 */
export const COARSE_MIN_PX_PER_MM = 7;
/** ... and when the texture is line-shaped: energy across the lines / along them (bed sparkle and JPEG noise are isotropic, ~1). */
export const COARSE_MIN_LINE_ANISOTROPY = 1.6;
/** Rise of the line texture (factor) from the smoothest patch to the roughest on a side for full confidence. */
export const COARSE_FULL_RISE = 2.5;
/** The smoothest patch must be solid plastic: its window's median level (0 = plastic, 1 = background) at most this. */
export const COARSE_MAX_SMOOTH_LEVEL = 0.2;
/** A texture window with more than this share of background (an edge or the bed inside: corners off) is not read. */
export const COARSE_MAX_WINDOW_BACKGROUND = 0.05;
/** A window whose texture runs ACROSS the lines' direction this much (anisotropy below it) holds an edge, not lines. */
export const COARSE_MIN_WINDOW_ANISOTROPY = 0.5;
/** Corner stability check: the block is shifted by this much along each axis, mm. */
export const COARSE_STABILITY_SHIFT_MM = 1.5;
/** Luma at or above this is blown out (glare on the bed). */
export const COARSE_SATURATED = 245;
export const COARSE_MAX_SATURATED_SHARE = 0.03;
/** On the bed, a window this far past the plastic level (brighter, away from the bed) is glare. (Backlit, darker = thicker plastic.) */
export const COARSE_MIN_WINDOW_LEVEL = -0.4;
/** This many present patches with unreadable windows: the corners are off, no reading. */
export const COARSE_MAX_UNREADABLE = 2;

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
  /** Line texture across the extrusion lines, in % of the plastic/background contrast (low = smooth = right). */
  texture?: number;
  /** Texture across the lines / along them (line-shaped texture ≫ 1, bed or JPEG noise ~1). */
  anisotropy?: number;
  /** Median level of the texture window (0 = plastic, 1 = background): a solid layer is near 0. */
  level?: number;
  /** Share of the texture window that looks like background (an edge or the bed inside: misregistered). */
  bgShare?: number;
  /** Why the texture was not used in the fit. */
  unreadable?: string;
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
  /** Photo pixels per mm on the block, and the median line anisotropy of the present patches. */
  resolution: { pxPerMm: number; anisotropy: number; readable: boolean };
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
  /** Re-read with the corners shifted ±COARSE_STABILITY_SHIFT_MM (default true; the re-reads themselves skip it). */
  stabilityCheck?: boolean;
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
        "On-bed photos need the corners of the patch block (the outer corners of the four corner patches): pass corners. Automatic corners only work backlit (the peeled sheet against a bright screen).",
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

  // Photo resolution on the block; the rectified view keeps up to ~16 px/mm so extrusion lines stay visible.
  const blockMmW = layout.block.x1 - layout.block.x0;
  const blockMmH = layout.block.y1 - layout.block.y0;
  const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const pxPerMm = Math.min(
    (dist(corners.frontLeft, corners.frontRight) + dist(corners.backLeft, corners.backRight)) / 2 / blockMmW,
    (dist(corners.frontLeft, corners.backLeft) + dist(corners.frontRight, corners.backRight)) / 2 / blockMmH,
  );
  const areaMm = Math.max(coarseArea(layout).x1 - coarseArea(layout).x0, coarseArea(layout).y1 - coarseArea(layout).y0);
  const S = Math.max(COARSE_ANALYSIS_SIZE, Math.min(1800, Math.round(areaMm * Math.min(16, pxPerMm * 1.3))));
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
  const all = layout.patches.map((p) => p.offset);
  const step = (all[all.length - 1] - all[0]) / (all.length - 1);
  const notes: string[] = [];
  if (note) notes.push(note);
  // The offset that looks right is read from the extrusion-line texture only: the right patch is the
  // smoothest, too high shows separated lines, too close squish ridges/grooves (texture rises on both
  // sides). A brightness "ridge" reading is not used: on PEI it is bed sparkle (a real camera snapshot
  // read every patch as a ridge, "too close", the wrong sign), and it was never calibrated on real photos.
  lineTexture(L, S, layout, lv, patches, mode);
  const present = patches.filter((p) => p.state === "present" && p.anisotropy !== undefined && !p.unreadable);
  const anisotropy = present.length ? median(present.map((p) => p.anisotropy!)) : 0;
  const readable = pxPerMm >= COARSE_MIN_PX_PER_MM && anisotropy >= COARSE_MIN_LINE_ANISOTROPY && present.length >= 3;
  // Missing/torn patches come in runs from the ends of the range: the lowest offsets (nozzle so close
  // that nothing came out) and the highest (too high, did not stick). One between present patches
  // means the corners are off (a misplaced window reads an empty gap) or a patch was knocked off.
  const byOffset = [...patches].sort((a, b) => a.offset - b.offset);
  const firstPresent = byOffset.findIndex((p) => p.state === "present");
  const lastPresent = byOffset.length - 1 - [...byOffset].reverse().findIndex((p) => p.state === "present");
  const holes = firstPresent < 0 ? [] : byOffset.slice(firstPresent, lastPresent + 1).filter((p) => p.state !== "present");
  let c: TextureFit = { delta: 0, status: "uncertain", confidence: 0 };
  const unreadable = patches.filter((p) => p.state === "present" && p.unreadable);
  if (readable && unreadable.length >= COARSE_MAX_UNREADABLE) {
    notes.push(`${unreadable.map((p) => `${p.name}: ${p.unreadable}`).join("; ")}. The corners do not fit the patches: check them (the outer corners of the four corner patches) and rephotograph`);
  } else if (readable && holes.length) {
    notes.push(
      `${holes.map((p) => `${p.name} ${p.state}`).join(", ")} between printed patches of lower and higher offset: a misplaced corner (a window on an empty gap) or a knocked-off patch; check the corners and rephotograph`,
    );
  } else if (readable) {
    c = textureFit(patches, step);
    if (c.refusal) notes.push(c.refusal);
  } else if (pxPerMm < COARSE_MIN_PX_PER_MM)
    notes.push(
      `the photo has ${pxPerMm.toFixed(1)} px per mm on the patches; the extrusion lines (~0.45 mm apart) need at least ${COARSE_MIN_PX_PER_MM}: take a closer photo (a phone straight above the patches, filling the frame) or peel the sheet and photograph it backlit`,
    );
  else if (present.length < 3) notes.push(`only ${present.length} patch(es) could be read (at least 3 are needed)`);
  else
    notes.push(
      `no line texture can be told from the bed texture or noise (line anisotropy ${anisotropy.toFixed(2)}, need ${COARSE_MIN_LINE_ANISOTROPY}): take a sharper, closer photo with light from the side, or photograph the peeled sheet backlit`,
    );
  // A missing or torn patch reads as "too high" only above the smoothest patch; below it the nozzle
  // was too close (nothing came out, or the patch welded to the bed and tore).
  if (c.smoothest !== undefined) for (const p of patches) if (p.state !== "present" && p.offset < c.smoothest) p.ignored = true;
  // Per-patch sign for the annotation: below the right offset too close, above it too high (no reading: 0).
  if (c.status === "uncertain") for (const p of patches) if (p.state === "present") p.score = 0;
  if (c.status !== "uncertain")
    for (const p of patches) {
      if (p.state !== "present") continue;
      const rough = c.floor !== undefined && p.texture !== undefined ? Math.max(0, Math.log(Math.max(1e-3, p.texture) / c.floor)) : 0;
      p.score = round3((p.offset > c.delta ? 1 : -1) * Math.min(COARSE_MISSING_SCORE, rough));
    }
  const ignored = patches.filter((p) => p.ignored);
  if (ignored.length)
    notes.push(
      `${ignored.map((p) => p.name).join(", ")} missing or torn below the smoothest patch: the nozzle may be too CLOSE there (nothing came out, or the patch welded to the bed and tore); left out of the fit`,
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
    c = { delta: 0, status: "uncertain", confidence: 0 };
    notes.push("no printed patch was found in the photo (no contrast between the cells and the gaps): check the photo and the corners; if nothing stuck at all, the nozzle is more than " + Math.abs(all[0]).toFixed(2) + " mm too high");
  }
  const cornerMissing = patches.filter((p) => p.rank < 4 && p.state === "missing");
  let confidence = c.confidence;
  if (cornerMissing.length && cornersSource === "auto") {
    confidence = round2(confidence * 0.5);
    notes.push(`corner patch(es) ${cornerMissing.map((p) => p.name).join(", ")} missing: automatic corners may be off; pass the corners of the block if the result looks wrong`);
  }
  // The reading must survive the corners being a little off: the block shifted by ±1.5 mm along each
  // axis must not reverse the direction, and must stay readable at least half the time (corners ~4 mm
  // off can line edges up with the windows so that no single window looks wrong).
  if (input.stabilityCheck !== false && !forceUncertain && confidence >= COARSE_MIN_CONFIDENCE && c.status !== "uncertain") {
    const ax = { x: (corners.frontRight.x - corners.frontLeft.x) / blockMmW, y: (corners.frontRight.y - corners.frontLeft.y) / blockMmW };
    const ay = { x: (corners.backLeft.x - corners.frontLeft.x) / blockMmH, y: (corners.backLeft.y - corners.frontLeft.y) / blockMmH };
    const d = COARSE_STABILITY_SHIFT_MM;
    const way0 = c.status === "out_of_range" ? Math.sign(c.delta) || (c.direction === "lower" ? -1 : 1) : Math.abs(c.delta) < COARSE_NO_CHANGE ? 0 : Math.sign(c.delta);
    let unread = 0;
    let reversed = false;
    for (const [sx, sy] of [[d, 0], [-d, 0], [0, d], [0, -d]]) {
      const mv = (q: Point) => ({ x: q.x + sx * ax.x + sy * ay.x, y: q.y + sx * ax.y + sy * ay.y });
      const shifted = { frontLeft: mv(corners.frontLeft), frontRight: mv(corners.frontRight), backRight: mv(corners.backRight), backLeft: mv(corners.backLeft) };
      const r = analyzeCoarse({ image, layout, mode, corners: shifted, annotate: false, stabilityCheck: false });
      if (r.nozzle === "unknown") unread++;
      else {
        const w = r.nozzle === "too_high" ? -1 : r.nozzle === "too_close" ? 1 : 0;
        if (w * way0 < 0) reversed = true;
      }
    }
    if (reversed || unread >= 3) {
      forceUncertain = true;
      notes.push(
        reversed
          ? `with the corners moved by ${d} mm the answer reverses: the corners do not fit the patches well enough; check them (the outer corners of the four corner patches)`
          : `with the corners moved by ${d} mm the photo becomes unreadable (${unread} of 4): the corners are probably off; check them (the outer corners of the four corner patches)`,
      );
    }
  }
  const status: ZoneStatus = forceUncertain || confidence < COARSE_MIN_CONFIDENCE ? "uncertain" : c.status;
  if (status === "uncertain") for (const p of patches) if (p.state === "present") p.score = 0;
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
  const textureOf = (p: CoarsePatchScore) => (p.texture !== undefined ? round2(p.texture) : undefined);
  for (const p of patches) if (p.texture !== undefined) p.texture = textureOf(p);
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
    resolution: { pxPerMm: round2(pxPerMm), anisotropy: round2(anisotropy), readable },
    mesh: meshOut,
    suggestion: notes.length ? notes.join("; ") + "." : null,
  };
  if (input.annotate !== false && encodePng) result.annotatedPng = encodePng(annotateCoarse(rect, layout, patches, best, status));
  return result;
}

/**
 * Line texture of every patch body (inset 2.5 mm): band-pass energy (0.15–1.2 mm) of profiles ACROSS the
 * extrusion lines (each averaged along 3 mm of line, so misaligned corners do not cancel the lines), and of
 * profiles ALONG them as the isotropic reference. In % of the plastic/background contrast.
 */
function lineTexture(L: Float32Array, S: number, layout: CoarseLayout, lv: { bg: number; plastic: number }, patches: CoarsePatchScore[], mode: PhotoMode) {
  const area = coarseArea(layout);
  const ppm = (S - 1) / Math.max(area.x1 - area.x0, area.y1 - area.y0);
  const contrast = Math.max(1, Math.abs(lv.bg - lv.plastic));
  const hp = Math.max(1, Math.round(0.6 * ppm));
  const lp = Math.max(0, Math.round(0.08 * ppm));
  const ma = (a: Float64Array, r: number) => {
    const out = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) {
      let sum = 0;
      let n = 0;
      for (let j = Math.max(0, i - r); j <= Math.min(a.length - 1, i + r); j++) {
        sum += a[j];
        n++;
      }
      out[i] = sum / n;
    }
    return out;
  };
  const energy = (prof: Float64Array) => {
    const a = ma(prof, lp);
    const b = ma(prof, hp);
    let e = 0;
    for (let i = 0; i < a.length; i++) e += (a[i] - b[i]) ** 2;
    return e / Math.max(1, a.length);
  };
  const sw = Math.max(2, Math.round(3 * ppm));
  // Level map (0 = plastic, 1 = background), blurred over ~0.5 mm: separated lines stay below 0.5.
  const span = Math.abs(lv.bg - lv.plastic) > 1e-6 ? lv.bg - lv.plastic : 1;
  const Bl = boxBlur(L.map((v) => (v - lv.plastic) / span), S, S, Math.max(1, Math.round(0.5 * ppm)));
  layout.patches.forEach((lp0, idx) => {
    const p = patches[idx];
    if (p.state === "missing") return;
    const body = { x0: lp0.rect.x0 + 2.5, x1: lp0.rect.x1 - 2.5, y0: lp0.rect.y0 + 2.5, y1: (lp0.rank === 0 ? layout.notch.y0 : lp0.rect.y1) - 2.5 };
    if (body.x1 - body.x0 < 4 || body.y1 - body.y0 < 4) return;
    const w = px(layout, body, S);
    const lvVals: number[] = [];
    let bgN = 0;
    let satN = 0;
    for (let y = w.y0; y < w.y1; y += 2)
      for (let x = w.x0; x < w.x1; x += 2) {
        const b = Bl[y * S + x];
        lvVals.push(b);
        if (b > 0.6) bgN++;
        if (L[y * S + x] >= COARSE_SATURATED) satN++;
      }
    p.level = round2(median(lvVals));
    p.bgShare = round3(bgN / Math.max(1, lvVals.length));
    const satShare = satN / Math.max(1, lvVals.length);
    const nx = w.x1 - w.x0;
    const ny = w.y1 - w.y0;
    let eAcross = 0;
    let kA = 0;
    for (let x0 = w.x0; x0 + sw <= w.x1; x0 += sw) {
      const prof = new Float64Array(ny);
      for (let y = 0; y < ny; y++) {
        let sum = 0;
        for (let x = x0; x < x0 + sw; x++) sum += L[(w.y0 + y) * S + x];
        prof[y] = sum / sw;
      }
      eAcross += energy(prof);
      kA++;
    }
    let eAlong = 0;
    let kL = 0;
    for (let y0 = w.y0; y0 + sw <= w.y1; y0 += sw) {
      const prof = new Float64Array(nx);
      for (let x = 0; x < nx; x++) {
        let sum = 0;
        for (let y = y0; y < y0 + sw; y++) sum += L[y * S + w.x0 + x];
        prof[x] = sum / sw;
      }
      eAlong += energy(prof);
      kL++;
    }
    if (!kA || !kL) return;
    const across = Math.sqrt(eAcross / kA);
    const along = Math.sqrt(eAlong / kL);
    p.texture = (100 * across) / contrast;
    p.anisotropy = round2(across / Math.max(1e-6, along));
    // Glare (a lamp, a flash): washed-out plastic reads smooth. On the bed the plastic is lit from the
    // front, so blown-out pixels are glare (backlit they are the screen between separated lines).
    if (mode === "on-bed" && satShare > COARSE_MAX_SATURATED_SHARE) p.unreadable = `${Math.round(satShare * 100)}% of its window is blown out (glare): retake the photo with diffuse light, no flash`;
    else if (mode === "on-bed" && p.level < COARSE_MIN_WINDOW_LEVEL) p.unreadable = `its window is far brighter than the plastic (level ${p.level}): glare`;
    else if (p.bgShare! >= COARSE_MAX_WINDOW_BACKGROUND) p.unreadable = `${Math.round(p.bgShare! * 100)}% of its window looks like background (an edge inside: corners off, or the patch is torn)`;
    else if (p.anisotropy < COARSE_MIN_WINDOW_ANISOTROPY) p.unreadable = `its texture runs across the extrusion lines (anisotropy ${p.anisotropy}): an edge inside its window, corners off`;
  });
}

/**
 * The smoothest patch: a unimodal fit (non-increasing, then non-decreasing) of log texture over the
 * offsets. Missing/torn patches above the smoothest one count as rougher than any read patch; below
 * it they are left out. Its minimum, refined by a parabola through its neighbours, is the offset that
 * looks right. Confidence: how much the texture rises on both sides (one side for out_of_range).
 */
interface TextureFit {
  delta: number;
  status: ZoneStatus;
  confidence: number;
  direction?: "raise" | "lower";
  /** Offset of the smoothest read patch, and its texture (the "right" level). */
  smoothest?: number;
  floor?: number;
  /** Why the fit refused (shown in the notes). */
  refusal?: string;
}

type FitPoint = { o: number; v: number; name: string };

function unimodal(pts: FitPoint[]) {
  let bestSse = Infinity;
  let bestFit: number[] = [];
  for (let m = 0; m < pts.length; m++) {
    const left = isotonic(pts.slice(0, m + 1).map((p) => -p.v)).map((v) => -v);
    const right = isotonic(pts.slice(m).map((p) => p.v));
    const f = [...left.slice(0, m), Math.min(left[m], right[0]), ...right.slice(1)];
    const sse = f.reduce((a, v, i) => a + (v - pts[i].v) ** 2, 0);
    if (sse < bestSse - 1e-12) {
      bestSse = sse;
      bestFit = f;
    }
  }
  return bestFit;
}

/** Minimum of the unimodal fit (parabola-refined) and how much the texture rises on each side. */
function solveFit(pts: FitPoint[], step: number): Omit<TextureFit, "smoothest" | "floor"> {
  const none = { delta: 0, status: "uncertain" as ZoneStatus, confidence: 0 };
  if (pts.length < 3) return none;
  const f = unimodal(pts);
  const lo = Math.min(...f);
  const idx = f.map((v, i) => [v, i] as const).filter(([v]) => v <= lo + 1e-9).map(([, i]) => i);
  const m = idx[Math.floor((idx.length - 1) / 2)];
  let delta = pts[m].o;
  if (idx.length > 1) delta = (pts[idx[0]].o + pts[idx[idx.length - 1]].o) / 2;
  else if (m > 0 && m < pts.length - 1) {
    // Parabola through the raw neighbours (in log), at most half a step.
    const a = pts[m - 1].v;
    const b = pts[m].v;
    const c = pts[m + 1].v;
    const den = a - 2 * b + c;
    if (den > 1e-9) delta += Math.max(-0.5, Math.min(0.5, (a - c) / (2 * den))) * step;
  }
  const riseL = Math.max(...f.slice(0, idx[0] + 1)) - lo;
  const riseR = Math.max(...f.slice(idx[idx.length - 1])) - lo;
  const full = Math.log(COARSE_FULL_RISE);
  const atLow = idx[0] === 0;
  const atHigh = idx[idx.length - 1] === pts.length - 1;
  if (atLow && atHigh) return none;
  if (atLow || atHigh) {
    // The smoothest patch is at an end of the range: the right one may lie beyond it.
    const conf = Math.min(1, (atLow ? riseR : riseL) / full);
    return { delta: pts[atLow ? 0 : pts.length - 1].o, status: "out_of_range", confidence: round2(conf), direction: atLow ? "lower" : "raise" };
  }
  return { delta, status: "ok", confidence: round2(Math.min(1, Math.min(riseL, riseR) / full)) };
}

/** Which way the nozzle should move: −1 lower (too high), +1 raise (too close), 0 within the deadband. */
const way = (r: { delta: number; status: ZoneStatus }) => (r.status === "out_of_range" ? (r.delta < 0 ? -1 : 1) : Math.abs(r.delta) < COARSE_NO_CHANGE ? 0 : Math.sign(r.delta));

function textureFit(patches: CoarsePatchScore[], step: number): TextureFit {
  const read = patches.filter((p) => p.state === "present" && p.texture !== undefined && !p.unreadable).sort((a, b) => a.offset - b.offset);
  const none: TextureFit = { delta: 0, status: "uncertain", confidence: 0 };
  if (read.length < 3) return none;
  const first: FitPoint[] = read.map((p) => ({ o: p.offset, v: Math.log(Math.max(1e-3, p.texture!)), name: p.name }));
  const f0 = unimodal(first);
  const m0 = f0.indexOf(Math.min(...f0));
  const maxV = Math.max(...first.map((p) => p.v));
  // Missing/torn patches above the smoothest: rougher than anything read.
  const extra = patches.filter((p) => p.state !== "present" && p.offset > first[m0].o).map((p) => ({ o: p.offset, v: maxV + Math.log(1.5), name: p.name }));
  const pts = [...first, ...extra].sort((a, b) => a.o - b.o);
  const smoothest = first[m0].o;
  const smoothestPatch = read[m0];
  const floor = Math.exp(Math.min(...first.map((p) => p.v)));
  const main = solveFit(pts, step);
  if (main.status === "uncertain") return { ...main, smoothest, floor };
  // A "too high" answer (lower the nozzle) needs a solid smoothest patch: a see-through film (thin,
  // nozzle far too close, little came out) is smooth too, and reading it as right would send the
  // nozzle further down. ("Too close" answers only raise the nozzle: the safe direction.)
  // Residual assumption: a too-close patch that is opaque AND as smooth as the right one is not caught
  // (the only real too-close evidence, the first print's −0.20…−0.30, showed ridges).
  if (way(main) < 0 && (smoothestPatch.level ?? 0) > COARSE_MAX_SMOOTH_LEVEL)
    return { delta: 0, status: "uncertain", confidence: 0, smoothest, floor, refusal: `the smoothest patch ${smoothestPatch.name} is not a solid layer (level ${smoothestPatch.level} toward the background, at most ${COARSE_MAX_SMOOTH_LEVEL}): it may be a thin film from a nozzle far too close` };
  // The reading must not hang on one patch (a blurred, smudged or glare-covered patch looks smooth):
  // leaving any one out must not reverse the direction nor move the result by more than 1.5 offset steps.
  let confidence = main.confidence;
  for (let i = 0; i < pts.length; i++) {
    const r = solveFit(pts.filter((_, j) => j !== i), step);
    if (r.status === "uncertain") continue;
    if (way(main) * way(r) < 0)
      return { delta: 0, status: "uncertain", confidence: 0, smoothest, floor, refusal: `the reading hangs on ${pts[i].name}: without it the answer reverses (check that patch for blur, glare or a smudge, and the corners)` };
    // Dropping the right patch of a sharp minimum moves it by up to a step plus the parabola's half step.
    if (Math.abs(r.delta - main.delta) > 1.5 * step + 1e-9)
      return { delta: 0, status: "uncertain", confidence: 0, smoothest, floor, refusal: `the reading hangs on ${pts[i].name}: without it the best offset moves by more than 1.5 steps (check that patch for blur, glare or a smudge, and the corners)` };
    confidence = Math.min(confidence, r.confidence);
  }
  return { ...main, confidence: round2(confidence), smoothest, floor };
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
  // Tab pixels (outside the patch bodies) are not the patch's coverage.
  const tabs = (layout.links ?? []).map((l) => px(layout, l.rect, S));
  const raw = layout.patches.map((p) => {
    const cell = px(layout, p.cell, S);
    const body = px(layout, p.rect, S);
    const onTab = (x: number, y: number) => !(x >= body.x0 && x < body.x1 && y >= body.y0 && y < body.y1) && tabs.some((t) => x >= t.x0 && x < t.x1 && y >= t.y0 && y < t.y1);
    const mm2 = layout.patches[0] === p ? (p.rect.x1 - p.rect.x0) * (p.rect.y1 - p.rect.y0) - (layout.notch.x1 - layout.notch.x0) * (layout.notch.y1 - layout.notch.y0) : (p.rect.x1 - p.rect.x0) * (p.rect.y1 - p.rect.y0);
    const pxArea = mm2 * ((S - 1) / (area.x1 - area.x0)) * ((S - 1) / (area.y1 - area.y0));
    let cov = 0;
    let n = 0;
    let speck = 0;
    let mid2 = 0;
    for (let y = cell.y0; y < cell.y1; y++) {
      for (let x = cell.x0; x < cell.x1; x++) {
        const i = y * S + x;
        if (tabs.length && onTab(x, y)) continue;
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
