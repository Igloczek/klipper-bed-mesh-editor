/**
 * Ladder photo analysis (pure): backlit photo of a printed ladder sheet ->
 * per-zone Z error -> corrected mesh.
 *
 * Sign convention (unit-tested): a patch printed with Z offset `o` (positive
 * raises the nozzle) that looks perfect means the nozzle there is too close by
 * `o`, so the mesh delta there is `+o` (a positive mesh delta also raises the
 * nozzle). Patch scores are signed the other way round from the uniform-sheet
 * classifier: > 0 = too HIGH, < 0 = too CLOSE.
 *
 * Reading (v1.5.4, textureZone): the right offset is the SMOOTHEST one. Each
 * patch's extrusion-line texture (windowTexture) rises on both sides of it: too
 * high = unmerged lines with the screen between them, too close = a thin,
 * over-squished film with ridges. Brightness is not used for the decision: a
 * thin too-close patch leaks light like a gapped one (the v1.5.3 print: the
 * brightness scorer said "too HIGH, position_endstop +0.06" for a nozzle that
 * was too close). Per zone: per-offset medians of log texture, one-minimum
 * fit, V refinement, no in-zone gradient (zones are blended by zonesToMesh).
 * The old gap/ridge features are kept per patch as diagnostics and for the
 * uniform-sheet mm/unit calibration (ladderMmPerUnit). zoneCrossing/fitZone
 * (the v1.0 signed-score model) remain for their unit tests only.
 */
import type { BedMesh } from "@/types/mesh";
import { serializeMesh } from "@/utils/meshParser";
import { drawText, textWidth } from "../annotate";
import { detectQuad } from "../corners";
import { roundTo } from "../deltas";
import { applyHomography, quadShapeProblem, solveHomography, type SheetCorners } from "../geometry";
import { boxBlur, createImage, luma, type RgbaImage } from "../image";
import { rectify } from "../rectify";
import { FRAME_LAYER2_CLEARANCE, LADDER_MAX_OFFSET_GAP, LADDER_MIN_CLEARANCE, type LadderLayout, type LadderZone, type Rect } from "./layout";

export const LADDER_ANALYSIS_SIZE = 1280;
export const LADDER_ANNOTATED_SIZE = 768;
/** Default and hard cap of |mesh delta| for a ladder correction, mm. */
export const LADDER_DEFAULT_MAX_DELTA = 0.15;
/**
 * Most a ladder moves any mesh point per print, mm (v1.5.4 council round 11, owner's decision): the texture model has
 * known limits (see LADDER_LIMITS) that can read the wrong way by up to about one offset step, so one print may cost at
 * most this much; a zone that needs more is moved by this and the next ladder print continues from there.
 */
export const LADDER_MAX_STEP_PER_PRINT = 0.02;
/** Known limits of the texture reading (README "Known limits"; follow-up issues). */
export const LADDER_LIMITS =
  "Known limits: a see-through film at the lowest offset that tore or is perforated can pass as the over-squished patch a lowering needs; too-high patches that barely roughen can make a raise read about one step too far; a defect smaller than a zone (~82 mm) gets its zone's value. Each costs at most the per-print cap.";
export const LADDER_MAX_DELTA_CAP = 0.2;
/** |fitted score| below this counts as "looks right". */
export const LADDER_DEADBAND = 0.15;

export interface LadderOptions {
  maxDelta: number;
  step: number;
}

export interface PatchScore {
  name: string;
  offset: number;
  /** Row (0 = front) and column (0 = left) in the zone. */
  i: number;
  j: number;
  /**
   * Signed reading relative to the zone's answer: > 0 too high (above the smoothest offset), < 0 too
   * close (below it); the size is how much rougher than the zone's smoothest level the patch is
   * (log texture / log LADDER_FULL_RISE). 0 = as smooth as the best patch.
   */
  score: number;
  /** Extrusion-line texture, % of the photo's plastic brightness level (v1.5.4: the reading). */
  texture?: number;
  /** Window brightness between the plastic (0) and the screen (1) level: a see-through film reads high. */
  level?: number;
  /** Window median brightness / the photo's plastic level (1 = as dark as solid plastic; a thin film is brighter). */
  bright?: number;
  /** v1.0 brightness features, diagnostics only (a thin over-squished patch leaks light too). */
  gap: number;
  ridge: number;
  /** The patch is gone (peeled off or never stuck): read as too high (score MISSING_SCORE). */
  missing?: boolean;
  /** Missing but left out of the zone fit (a sibling at its offset was read, or a higher patch reads right/too close). */
  ignored?: boolean;
}

/** Score of a missing/detached patch: clearly too high (the nozzle was too far from the bed to make it stick). */
export const MISSING_SCORE = 3;

export type ZoneStatus = "ok" | "out_of_range" | "uncertain";

export interface GlobalShift {
  /** "lower": the nozzle is too high everywhere; "raise": too close everywhere. */
  direction: "raise" | "lower";
  /**
   * The truth lies at least this far, mm (+ = raise the nozzle): the nearest offset that read rougher. A diagnosis,
   * not a correction to apply (v1.5.4 council round 10): the ladder cannot rule out a local defect smaller than a
   * zone, so the global Z is measured with the coarse Z test instead.
   */
  atLeast: number;
  /** Zones beyond the ladder on this side / readable zones. */
  zones: number;
  readable: number;
}

/** A readable zone this far (mm) on the other side of 0 vetoes a global shift. */
export const GLOBAL_SHIFT_CONTRA = 0.01;

export interface ZoneResult {
  zx: number;
  zy: number;
  /** Mesh delta at the zone centre (mm, + raises the nozzle) = the offset that looks right there. */
  delta: number;
  /** Fitted in-zone gradient of the delta, mm per mm (x to the right, y to the back). */
  gx: number;
  gy: number;
  /** false: too little contrast to fit a gradient; the zone is treated as flat. */
  gradientFitted: boolean;
  status: ZoneStatus;
  /** For out_of_range: which way the true value lies beyond the ladder. */
  direction?: "raise" | "lower";
  /** In range but at the ladder's end with nothing seen beyond it: the true value may be further out. */
  edge?: "raise" | "lower";
  /**
   * For out_of_range: the true value lies at least this far, mm (the end offset minus half a step toward
   * the ladder: the end is the smoothest, so the truth is nearer to it than to its neighbour).
   */
  beyond?: number;
  /**
   * The offset whose patches read smoothest, also in zones left uncertain (detectGlobalShift: bounds from readable
   * zones; any zone whose smoothest offset is not the end vetoes a shift past that end).
   */
  smoothest?: number;
  confidence: number;
  /** RMS of the patch scores around the fitted monotone curve. */
  residual: number;
  patches: PatchScore[];
}

export interface LadderAnalysis {
  mesh: string;
  meshName: string;
  /** [row][col] mesh-point deltas, row 0 = front. */
  deltas: number[][];
  zones: ZoneResult[];
  corners: SheetCorners;
  cornersSource: "auto" | "manual";
  /**
   * byStructure: the fiducial alone was not clear, but the Latin squares excluded this many of the 8 readings
   * (orientationStructure) and the notch clearly beat the rest.
   */
  orientation: { score: number; margin: number; agreesWithCorners: boolean; byStructure?: number };
  /** Frame lattice registration (null without a frame). */
  registration: LatticeRegistration | null;
  annotatedPng?: Uint8Array;
  /** mm per uniform-sheet badness unit, measured from the ladder's own patches (null if too few). */
  mmPerUnit: number | null;
  summary: { zones: number; ok: number; outOfRange: number; uncertain: number; maxRaise: number; maxLower: number; missingPatches: number };
  /**
   * Most readable zones lie beyond the ladder on the same side: the printer's
   * global Z is off, not the mesh. Then no local correction is returned
   * (deltas 0, mesh unchanged): apply the global shift first (or run the
   * coarse test), then print the ladder again.
   */
  globalShift: GlobalShift | null;
  suggestion: string | null;
  options: LadderOptions;
}

// ---------------------------------------------------------------- geometry

/** Normalised sheet coordinates: u = 0 left .. 1 right, w = 0 back .. 1 front (rectified image axes). */
function bedToUW(layout: LadderLayout, x: number, y: number) {
  const s = layout.sheet;
  return { u: (x - s.x0) / (s.x1 - s.x0), w: 1 - (y - s.y0) / (s.y1 - s.y0) };
}

/** Distance (mm) kept between a scoring window and the frame's ribs. */
export const FRAME_WINDOW_MARGIN = 2;

/** Scoring window of a patch's clear area with the frame: inset by FRAME_WINDOW_MARGIN mm, at most 30% of each side. */
function frameWindow(layout: LadderLayout, r: Rect, S: number) {
  const w = r.x1 - r.x0;
  const h = r.y1 - r.y0;
  return rectPx(layout, r, S, Math.min(FRAME_WINDOW_MARGIN, 0.3 * w) / w, Math.min(FRAME_WINDOW_MARGIN, 0.3 * h) / h);
}

/** Rectified-pixel window of a bed rect, inset by fractions of its own size. */
function rectPx(layout: LadderLayout, r: Rect, S: number, insetX = 0, insetY = 0) {
  const a = bedToUW(layout, r.x0, r.y1); // top-left in image (back-left)
  const b = bedToUW(layout, r.x1, r.y0);
  const ix = (b.u - a.u) * insetX;
  const iy = (b.w - a.w) * insetY;
  return {
    x0: Math.max(0, Math.round((a.u + ix) * (S - 1))),
    x1: Math.min(S, Math.round((b.u - ix) * (S - 1))),
    y0: Math.max(0, Math.round((a.w + iy) * (S - 1))),
    y1: Math.min(S, Math.round((b.w - iy) * (S - 1))),
  };
}

/** The 8 ways canonical (u, w) can sit in an image-aligned rectification (a, b). */
export const DIHEDRAL: ((u: number, w: number) => [number, number])[] = [
  (u, w) => [u, w],
  (u, w) => [1 - u, w],
  (u, w) => [u, 1 - w],
  (u, w) => [1 - u, 1 - w],
  (u, w) => [w, u],
  (u, w) => [1 - w, u],
  (u, w) => [w, 1 - u],
  (u, w) => [1 - w, 1 - u],
];

function meanIn(L: Float32Array, S: number, t: (u: number, w: number) => [number, number], u0: number, u1: number, w0: number, w1: number) {
  let acc = 0;
  let n = 0;
  const N = 12;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const [a, b] = t(u0 + ((u1 - u0) * (i + 0.5)) / N, w0 + ((w1 - w0) * (j + 0.5)) / N);
      const x = Math.min(S - 1, Math.max(0, Math.round(a * (S - 1))));
      const y = Math.min(S - 1, Math.max(0, Math.round(b * (S - 1))));
      acc += L[y * S + x];
      n++;
    }
  }
  return acc / n;
}

/**
 * Score each of the 8 orientations by how much brighter (= empty, the screen
 * shows through) the fiducial window is than the strip next to it.
 */
export function orientationScores(rect: RgbaImage, layout: LadderLayout, shift: ShiftField | null = null): number[] {
  const S = rect.width;
  const L = luma(rect);
  // Where the lattice registration puts the fiducial (the shift is ~0 on a rotated/mirrored sheet: the lattice is symmetric).
  const d = shift ? shift((layout.fiducial.x0 + layout.fiducial.x1) / 2, (layout.fiducial.y0 + layout.fiducial.y1) / 2) : { dx: 0, dy: 0 };
  const f = { x0: layout.fiducial.x0 + d.dx, x1: layout.fiducial.x1 + d.dx, y0: layout.fiducial.y0 + d.dy, y1: layout.fiducial.y1 + d.dy };
  const a = bedToUW(layout, f.x0, f.y1);
  const b = bedToUW(layout, f.x1, f.y0);
  const du = (b.u - a.u) * 0.25;
  const dw = (b.w - a.w) * 0.2;
  const [u0, u1, w0, w1] = [a.u + du, b.u - du, a.w + dw, b.w - dw];
  const h = w1 - w0;
  // Reference: the same strip just in front of the fiducial (always printed).
  const sorted = [...L].sort((x, y) => x - y);
  const med = Math.max(1, sorted[Math.floor(sorted.length / 2)]);
  return DIHEDRAL.map((t) => {
    const fid = meanIn(L, S, t, u0, u1, w0, w1);
    const ref = meanIn(L, S, t, u0, u1, b.w + h * 0.1, b.w + h * 1.1); // starts past the notch's front edge
    return (fid - ref) / med;
  });
}

/** With the Latin squares excluding the mirrored readings, the notch must beat the remaining ones by this much… */
const STRUCTURE_FIDUCIAL_MIN_MARGIN = 0.075;
/** …and score at least this multiple of the best of them. */
const STRUCTURE_FIDUCIAL_RATIO = 2;
/** A remaining rival whose notch score is below this is covered, not plain: its reading proves nothing. */
const STRUCTURE_RIVAL_MIN_SCORE = -0.05;
/** Per-zone ln F is clamped to this range (one striking zone must not decide alone). */
const STRUCTURE_LN_F = [-2.3, 4.6] as const;

/**
 * How well each of the 8 readings of the sheet (DIHEDRAL, same indices as orientationScores) fits the
 * zones' Latin squares: per zone, the one-way ANOVA F of the patches' log brightness grouped by the offset
 * that reading assigns them (patches printed at one offset share a thickness, so a brightness, under the
 * backlight), ln F summed over the zones. Read as printed this is large; a reading that scrambles the offsets
 * scores about 0 per zone. A reading is excluded when it scores more than 2·√zones + 2 below the best, and
 * only when the best is that far above 0 itself (else null: the squares say nothing, e.g. a sheet whose
 * patches all look alike). Readings that map every square onto itself (the default squares are symmetric
 * under the 180° turn and both transposes) score alike: only the fiducial tells those apart.
 * Costs a rectification, lattice registration and patch scoring per reading.
 */
export function orientationStructure(image: RgbaImage, corners: SheetCorners, layout: LadderLayout): { sums: number[]; allowed: boolean[]; excluded: number; fiducialRead: boolean[] } | null {
  const quad = { tl: corners.backLeft, tr: corners.backRight, br: corners.frontRight, bl: corners.frontLeft };
  const offsets = layout.params.offsets;
  const byZone = layout.zones.map((z) => layout.patches.map((p, i) => (p.zx === z.zx && p.zy === z.zy ? i : -1)).filter((i) => i >= 0));
  const f = layout.fiducial;
  const fidIdx = layout.patches.findIndex((p) => p.cell.x0 <= f.x0 && p.cell.x1 >= f.x1 && p.cell.y0 <= f.y0 && p.cell.y1 >= f.y1);
  const fiducialRead: boolean[] = [];
  const sums = DIHEDRAL.map((t) => {
    const c = cornersFor(t, quad);
    const rect = rectify(image, c, LADDER_ANALYSIS_SIZE);
    const ring = screenRing(image, c, LADDER_ANALYSIS_SIZE, layout);
    const reg = registerLattice(rect, layout, ring ?? screenRing(image, c, LADDER_ANALYSIS_SIZE, layout, 2), !ring);
    const sc = patchScores(rect, layout, reg.field, ring);
    // Read AND solid: a see-through film would mute a true notch as much as a missing patch does.
    fiducialRead.push(fidIdx >= 0 && !sc[fidIdx].missing && (sc[fidIdx].level ?? Infinity) <= LADDER_MAX_SMOOTH_LEVEL);
    let sum = 0;
    for (const idx of byZone) {
      const groups = offsets.map((o) => idx.filter((i) => layout.patches[i].offset === o && !sc[i].missing && sc[i].bright !== undefined && sc[i].bright! > 0).map((i) => Math.log(sc[i].bright!)));
      const all = groups.flat();
      const k = groups.filter((g) => g.length).length;
      if (k < 2 || all.length - k < 2) continue;
      const mean = all.reduce((a, b) => a + b, 0) / all.length;
      let ssb = 0;
      let ssw = 0;
      for (const g of groups) {
        if (!g.length) continue;
        const gm = g.reduce((a, b) => a + b, 0) / g.length;
        ssb += g.length * (gm - mean) ** 2;
        for (const v of g) ssw += (v - gm) ** 2;
      }
      const f = ssb / (k - 1) / Math.max(1e-12, ssw / (all.length - k));
      sum += Math.max(STRUCTURE_LN_F[0], Math.min(STRUCTURE_LN_F[1], Math.log(Math.max(1e-6, f))));
    }
    return sum;
  });
  const tau = 2 * Math.sqrt(layout.zones.length) + 2;
  const top = Math.max(...sums);
  if (!(top > tau)) return null;
  const allowed = sums.map((v) => v >= top - tau);
  return { sums: sums.map(round2), allowed, excluded: allowed.filter((a) => !a).length, fiducialRead };
}

export function cornersFor(t: (u: number, w: number) => [number, number], quad: { tl: P; tr: P; br: P; bl: P }): SheetCorners {
  const pick = (u: number, w: number): P => {
    const [a, b] = t(u, w);
    if (a < 0.5) return b < 0.5 ? quad.tl : quad.bl;
    return b < 0.5 ? quad.tr : quad.br;
  };
  return { backLeft: pick(0, 0), backRight: pick(1, 0), frontRight: pick(1, 1), frontLeft: pick(0, 1) };
}
type P = { x: number; y: number };

/** Automatic outline: opposite sides and aspect may differ by up to 30% (perspective). */
export const LADDER_OUTLINE_TOLERANCE = 0.7;

/** Find the sheet and name its corners by bed position using the fiducial. */
export function locateLadder(img: RgbaImage, layout: LadderLayout) {
  // Close gaps between zones (none by default) so the whole ladder is one blob.
  const sheetMm = Math.max(layout.sheet.x1 - layout.sheet.x0, layout.sheet.y1 - layout.sheet.y0);
  const pxPerMm = Math.max(img.width, img.height) / sheetMm;
  const quad = detectQuad(img, "backlit", { closeRadius: 3 + Math.ceil(layout.params.gap * pxPerMm * 0.75) });
  const base: SheetCorners = { backLeft: quad.tl, backRight: quad.tr, frontRight: quad.br, frontLeft: quad.bl };
  // A torn sheet or strings can pull a corner far off: such a quad is not oriented (by the fiducial,
  // which then picks a rotated, meaningless reading) and the analysis refuses it.
  // The quad is not oriented yet (a 90° photo swaps width and height); 0.7: a phone tilted ~30° gives
  // ~25% keystone and still registers, while a torn edge pulled one real quad's sides to 838 vs 1293 px.
  const aspect = (layout.sheet.x1 - layout.sheet.x0) / (layout.sheet.y1 - layout.sheet.y0);
  const outline = quadShapeProblem(base, aspect, LADDER_OUTLINE_TOLERANCE) && quadShapeProblem(base, 1 / aspect, LADDER_OUTLINE_TOLERANCE);
  if (outline) return { corners: base, orientation: { score: 0, margin: 0 }, outlineProblem: outline };
  const small = rectify(img, base, 384);
  const scores = orientationScores(small, layout);
  const order = scores.map((s, i) => [s, i] as const).sort((x, y) => y[0] - x[0]);
  const [best, second] = order;
  return {
    corners: cornersFor(DIHEDRAL[best[1]], quad),
    orientation: { score: round3(best[0]), margin: round3(best[0] - second[0]) },
    outlineProblem: null as string | null,
  };
}

// ---------------------------------------------------------------- features

// ---------------------------------------------------------------- lattice registration

/** Search range (mm) for a rib around its expected position (less on small cells: never reach the next rib). */
export const LATTICE_SEARCH = 4.5;
/** A rib must be this much darker (relative) than the 75th percentile of its profile. */
const LATTICE_MIN_CONTRAST = 0.1;
/**
 * The outer band must be this much (relative) darker than the first patches inside it. Lower than
 * LATTICE_MIN_CONTRAST: on the real backlit photo #12 the back band reads ~11% darker than its
 * patches, while on a whole-cell error both samples are patches (a blurred rib can make the "band"
 * sample ~5% darker, so not lower than this).
 */
const BAND_MIN_CONTRAST = 0.08;
/** One cell inside a side, a zone segment above this shows bare screen where the first patches should be: a torn-off true band (real photos ≤ 1.07, torn 1.33). */
const BAND_INSIDE_TORN_RATIO = 1.2;
/** At the fitted edge, a zone segment's first-patch sample above this × the median over all sides is bare screen, not plastic (synthetic misplaced edge 1.32; real photos ≤ 1.05, one torn segment 1.23). */
const BAND_INNER_SCREEN_RATIO = 1.15;
/** With the screen around the sheet measured (`screenRing`), a band or first-patch sample at least this share of the screen predicted there is bare screen (bare screen ~1; real plastic and band ≤ 0.88, a light filament does not reach it). */
const BAND_SCREEN_LEVEL = 0.93;
/** At the fitted edge, a side whose first-patch samples are bare screen in at least this share of its cells has its outline past the sheet's end (misplaced edge: every cell; peeled too-high patches along a correct edge: about half). */
const BAND_BARE_CELL_SHARE = 0.75;
/** With a ring, a bare cell must still be this much brighter than the median first patch in raw brightness: a 0.7× grey surround on one side makes the ring read low there and plastic reach 1.25 in screen units, but only ~1.0 raw (a 20–25 % ramp toward a misplaced side leaves its bare screen 1.10–1.15). */
const BAND_INNER_RAW_MIN = 1.07;
/** One cell in, a band sample at the screen's level counts only when also this much brighter than the patches inside it (both missing: a peeled correct edge, ratio ~1; a torn band beside lighter plastic 1.19; real photos ≤ 1.12). */
const BAND_INSIDE_SCREEN_RATIO = 1.1;
/**
 * The band is plastic two layers thick: band/inner at least this (real photos 0.69–0.89; 0.48 at gamma 2). Darker is something else
 * past a misplaced edge (a dark object against the bare screen between the true and the supposed edge: 0.11).
 */
const BAND_MIN_RATIO = 0.3;
/** Share of the zone segments along a side of the block where the band must show (median over the segment's cells) for that side to count. */
const BAND_SIDE_MIN_SHARE = 0.6;
/** Share of each axis's seams where a rib must be found. */
const LATTICE_MIN_FOUND = 0.85;
/** Ribs count as absent on an axis only when fewer than this share of its seams were found. */
const RIBS_ABSENT_MAX_FOUND = 0.5;
/** The whole-cell search finding ribs beyond the normal range at this share of an axis's seams = displaced (corners off). */
const RIBS_DISPLACED_SHARE = 0.1;
/** Ribs that were found must sit within this (median, mm) of the corners' grid for the no-ribs fallback (the scoring windows keep 2 mm + rib/2 from each seam). */
const RIBS_ABSENT_MAX_SHIFT = 1.5;
/** Faint ribs: in every zone, on one axis at least, this share of the seams must show a rib… */
const RIBS_ON_GRID_MIN_SHARE = 0.5;
/** …each axis must show ribs at this share of its seams overall… */
const RIBS_ON_GRID_MIN_AXIS = 0.15;
/** …and the median |offset| of those found from the corners' grid (per axis, and per zone and axis) must be at most this (mm). */
const RIBS_ON_GRID_MAX_SHIFT = 1.5;
/** Zone confidence factor when the ribs are absent and the windows rest on the corners + fiducial alone. */
export const NO_RIBS_CONFIDENCE = 0.6;
/** Without ribs, each zone is re-read with the corners moved by this much (mm) and must not change. */
export const NO_RIBS_STABILITY_MM = 3;

/** Corners moved by NO_RIBS_STABILITY_MM: the whole sheet ±x and ±y (sheet axes), then each corner outward. */
function noRibsPerturbations(c: SheetCorners, layout: LadderLayout): SheetCorners[] {
  const w = layout.sheet.x1 - layout.sheet.x0;
  const h = layout.sheet.y1 - layout.sheet.y0;
  // Sheet axes in the image, per mm: x from left to right, y from front to back.
  const ux = { x: (c.backRight.x - c.backLeft.x + c.frontRight.x - c.frontLeft.x) / (2 * w), y: (c.backRight.y - c.backLeft.y + c.frontRight.y - c.frontLeft.y) / (2 * w) };
  const uy = { x: (c.backLeft.x - c.frontLeft.x + c.backRight.x - c.frontRight.x) / (2 * h), y: (c.backLeft.y - c.frontLeft.y + c.backRight.y - c.frontRight.y) / (2 * h) };
  const d = NO_RIBS_STABILITY_MM;
  const mv = (p: { x: number; y: number }, mx: number, my: number) => ({ x: p.x + ux.x * mx + uy.x * my, y: p.y + ux.y * mx + uy.y * my });
  const all = (mx: number, my: number): SheetCorners => ({ backLeft: mv(c.backLeft, mx, my), backRight: mv(c.backRight, mx, my), frontRight: mv(c.frontRight, mx, my), frontLeft: mv(c.frontLeft, mx, my) });
  return [
    all(d, 0),
    all(-d, 0),
    all(0, d),
    all(0, -d),
    { ...c, backLeft: mv(c.backLeft, -d, d) },
    { ...c, backRight: mv(c.backRight, d, d) },
    { ...c, frontRight: mv(c.frontRight, d, -d) },
    { ...c, frontLeft: mv(c.frontLeft, -d, -d) },
  ];
}

export interface LatticeRegistration {
  /** Seam segments where a rib was found / looked for. */
  found: number;
  expected: number;
  /** Largest fitted shift over the patches, mm (how far the corners were off). */
  maxShiftMm: number;
  /** 90th percentile of |measured − fitted| over the found seams, mm. */
  residualMm: number;
  /** The shift field is applied to the scoring windows. */
  applied: boolean;
  /** Why it was not applied, or a caution. */
  note: string | null;
  /**
   * Not applied because the ribs are absent (not printed: e.g. a print cancelled during the frame's
   * second layer): a search across the whole cell found no lattice either. Only then may the analysis
   * fall back to the corners alone (with the fiducial agreeing), at lower confidence.
   */
  ribsAbsent?: boolean;
  /**
   * Not applied because too few ribs were found (faint ribs), but in every zone those found sit
   * where the corners put them and none was found displaced: the corners are confirmed by the ribs,
   * so the analysis may read from the corners (with the fiducial agreeing), at lower confidence.
   */
  ribsOnGrid?: boolean;
}

/** Shift (mm, bed axes) of the photo's ribs from where the corners put them. */
export type ShiftField = (x: number, y: number) => { dx: number; dy: number };

function fitBilinear(pts: { x: number; y: number; v: number }[], cx: number, cy: number, sc: number) {
  // v ≈ a + b·X + c·Y + d·X·Y with X, Y centred and scaled; least squares (normal equations, 4×4).
  const A = Array.from({ length: 4 }, () => new Float64Array(4));
  const B = new Float64Array(4);
  for (const p of pts) {
    const X = (p.x - cx) / sc;
    const Y = (p.y - cy) / sc;
    const f = [1, X, Y, X * Y];
    for (let i = 0; i < 4; i++) {
      B[i] += f[i] * p.v;
      for (let j = 0; j < 4; j++) A[i][j] += f[i] * f[j];
    }
  }
  for (let i = 0; i < 4; i++) A[i][i] += 1e-9;
  // Gaussian elimination.
  const M = A.map((r, i) => [...r, B[i]]);
  for (let c = 0; c < 4; c++) {
    let piv = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) return null;
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 5; k++) M[r][k] -= f * M[c][k];
    }
  }
  const k = M.map((r, i) => r[4] / r[i]);
  return (x: number, y: number) => {
    const X = (x - cx) / sc;
    const Y = (y - cy) / sc;
    return k[0] + k[1] * X + k[2] * Y + k[3] * X * Y;
  };
}

/**
 * Find the frame's ribs on the rectified sheet: the two-layer lattice is the
 * darkest line near every seam of a backlit photo. Each seam is measured per
 * patch row/column (the centre of the dark run around the darkest point of
 * the mean profile, within ±min(LATTICE_SEARCH, patch/2 − rib/2 − 0.3) mm), then a bilinear shift field is fitted, which absorbs
 * corner misregistration and mild perspective/lens error. Without a frame,
 * or when too few ribs are found, nothing is applied.
 */
export function registerLattice(rect: RgbaImage, layout: LadderLayout, ring: ScreenRing | null = null, partialRing = false): { field: ShiftField | null; info: LatticeRegistration } {
  const none = (note: string, found = 0, expected = 0) => ({ field: null, info: { found, expected, maxShiftMm: 0, residualMm: 0, applied: false, note } });
  if (!layout.frame) return none("no frame");
  const S = rect.width;
  const L = luma(rect);
  const sh = layout.sheet;
  const pxX = (S - 1) / (sh.x1 - sh.x0);
  const pxY = (S - 1) / (sh.y1 - sh.y0);
  const at = (x: number, y: number) => {
    const u = Math.round((x - sh.x0) * pxX);
    const w = Math.round((sh.y1 - y) * pxY);
    return u < 0 || w < 0 || u >= S || w >= S ? NaN : L[w * S + u];
  };
  const screenAt = ring ? (x: number, y: number) => ring((x - sh.x0) * pxX / S - 0.5, (sh.y1 - y) * pxY / S - 0.5) : null;
  const b = layout.block;
  const xs = [...new Set(layout.patches.map((p) => p.cell.x0))].filter((v) => v > b.x0 + 1e-6).sort((p, q) => p - q);
  const ys = [...new Set(layout.patches.map((p) => p.cell.y0))].filter((v) => v > b.y0 + 1e-6).sort((p, q) => p - q);
  const colsX = [...new Set(layout.patches.map((p) => `${p.cell.x0},${p.cell.x1}`))].map((k) => k.split(",").map(Number));
  const rowsY = [...new Set(layout.patches.map((p) => `${p.cell.y0},${p.cell.y1}`))].map((k) => k.split(",").map(Number));
  const rib = layout.params.rib;
  const step = 1 / Math.max(pxX, pxY);
  // Profile window: up to (nearly) the midpoint between ribs. A rib counts only if its whole dark run lies
  // inside it, so its centre is within `search` = window − rib/2; a neighbouring rib (a cell away) cannot be.
  const window0 = Math.min(LATTICE_SEARCH + rib / 2, layout.patch / 2 - 0.3);
  let window = window0;
  let search = window - rib / 2;
  // One seam segment: profile across it, averaged along the segment.
  const measure = (pos: number, a0: number, a1: number, vertical: boolean) => {
    const prof: number[] = [];
    const ts: number[] = [];
    for (let t = -window; t <= window + 1e-9; t += step) {
      let sum = 0;
      let n = 0;
      for (let a = a0 + rib; a <= a1 - rib; a += step * 2) {
        const v = vertical ? at(pos + t, a) : at(a, pos + t);
        if (!Number.isNaN(v)) {
          sum += v;
          n++;
        }
      }
      if (!n) return null;
      prof.push(sum / n);
      ts.push(t);
    }
    // Average over one rib width (a matched box filter), then the dark run around the darkest point.
    // Narrower smoothing let ridges parallel to the seam (dark bands ~1.5 mm apart, darker than a
    // 1.2 mm rib at their crest) win over the rib; a rib-wide box flattens them and keeps the rib.
    const r = Math.max(1, Math.round(Math.max(rib / 3, Math.min(rib / 2, 0.6)) * Math.max(pxX, pxY)));
    const sm = prof.map((_, i) => {
      let s2 = 0;
      let n = 0;
      for (let k = Math.max(0, i - r); k <= Math.min(prof.length - 1, i + r); k++) {
        s2 += prof[k];
        n++;
      }
      return s2 / n;
    });
    // Only where the whole box fits: at the ends it averages fewer samples and a ridge there passes for a rib.
    if (sm.length < 2 * r + 3) return null;
    let best = r;
    for (let i = r + 1; i < sm.length - r; i++) if (sm[i] < sm[best]) best = i;
    const sorted = [...sm].sort((p, q) => p - q);
    // Patch level: the 75th percentile (a wide rib can fill most of the profile, pulling the median down).
    const patchLevel = sorted[Math.floor(sorted.length * 0.75)];
    // The rib must be clearly darker than the patches either side.
    if (patchLevel <= 0 || (patchLevel - sm[best]) / patchLevel < LATTICE_MIN_CONTRAST) return null;
    // Its run (darker than halfway to the patch level) must end inside the window on both sides;
    // its centre (not the darkest point: a wide rib is a flat plateau) is the rib's position.
    // Halfway to each side's own level: the patches either side may differ a lot (a ridged patch
    // next to a clean one), and the darker side must not pass for part of the rib.
    const level = (part: number[]) => {
      const q = [...part].sort((p, q2) => p - q2);
      return Math.min(patchLevel, q[Math.floor(q.length * 0.75)]);
    };
    const thrLo = (sm[best] + level(sm.slice(0, best + 1))) / 2;
    const thrHi = (sm[best] + level(sm.slice(best))) / 2;
    let lo = best;
    let hi = best;
    while (lo > 0 && sm[lo - 1] < thrLo) lo--;
    while (hi < sm.length - 1 && sm[hi + 1] < thrHi) hi++;
    if (lo === 0 || hi === sm.length - 1) return null;
    const centre = (ts[lo] + ts[hi]) / 2;
    return Math.abs(centre) <= search ? centre : null;
  };
  const mx: { x: number; y: number; v: number }[] = [];
  const my: { x: number; y: number; v: number }[] = [];
  for (const x of xs) for (const [y0, y1] of rowsY) {
    const t = measure(x, y0, y1, true);
    if (t !== null) mx.push({ x, y: (y0 + y1) / 2, v: t });
  }
  for (const y of ys) for (const [x0, x1] of colsX) {
    const t = measure(y, x0, x1, false);
    if (t !== null) my.push({ x: (x0 + x1) / 2, y, v: t });
  }
  const expected = xs.length * rowsY.length + ys.length * colsX.length;
  const found = mx.length + my.length;
  // Per axis: corners off by more than the search range on one axis still find
  // every rib on the other one (and some neighbouring ribs on the shifted axis).
  if (mx.length < Math.max(4, LATTICE_MIN_FOUND * xs.length * rowsY.length) || my.length < Math.max(4, LATTICE_MIN_FOUND * ys.length * colsX.length)) {
    // Absent ribs, or corners off by more than the search range? Look across (nearly) the whole cell:
    // a lattice that is there but displaced is found then, and the corners are wrong.
    // Absent ribs, or ribs off the corners' grid? Decided per axis (one well-placed axis must not
    // vouch for a shifted one): an axis counts as "absent" only when the normal search found under
    // half of its seams, a search across (nearly) the whole cell finds hardly any rib beyond the
    // normal range (nothing displaced), and the few found sit on the grid.
    const narrowSearch = search;
    window = layout.patch / 2 - 0.3;
    search = window - rib / 2;
    const axis = (pos: number[], spans: number[][], vertical: boolean, got: { v: number }[]) => {
      const exp = pos.length * spans.length;
      let beyond = 0;
      for (const p of pos) for (const [a0, a1] of spans) {
        const t = measure(p, a0, a1, vertical);
        if (t !== null && Math.abs(t) > narrowSearch) beyond++;
      }
      const sh = got.map((m) => Math.abs(m.v)).sort((p, q) => p - q);
      const med = sh.length >= 3 ? sh[Math.floor(sh.length / 2)] : 0;
      return { exp, beyond, med, absent: got.length < RIBS_ABSENT_MAX_FOUND * exp && beyond < RIBS_DISPLACED_SHARE * exp && med <= RIBS_ABSENT_MAX_SHIFT };
    };
    const ax = axis(xs, rowsY, true, mx);
    const ay = axis(ys, colsX, false, my);
    const absent = ax.absent && ay.absent;
    // Faint ribs (low contrast; real v1.5.1 photo lit from the front: 130 of 132 vertical seams show a rib,
    // 30 of 132 horizontal ones, whose lit top edge cancels the dark line) that sit where the corners put
    // them, and none found displaced. Per zone, one axis must show a rib at half its seams, and on both
    // axes the ribs found in the zone must be on the grid (median offset small): a corner a few mm off
    // displaces the ribs near it. Each axis needs some ribs (the faint one is checked where it shows).
    const zoneStats = (got: { x: number; y: number; v: number }[], pos: number[], spans: number[][], vertical: boolean) =>
      layout.zones.map((z) => {
        const inZ = (x: number, y: number) => x >= z.rect.x0 && x < z.rect.x1 && y >= z.rect.y0 && y < z.rect.y1;
        let exp = 0;
        for (const p of pos) for (const [a0, a1] of spans) if (vertical ? inZ(p, (a0 + a1) / 2) : inZ((a0 + a1) / 2, p)) exp++;
        // Signed offsets: corners a few mm off move every rib of a zone the same way, while stray finds on a
        // faint axis (patch texture) scatter both ways (v1.5.3: with the 6.5 mm band default, a zone's 4 real
        // faint-axis ribs at <= 0.3 mm plus 6 stray finds at -1.9..+3.0 mm gave a |offset| median of 1.6 mm).
        const mine = got.filter((m) => inZ(m.x, m.y)).map((m) => m.v).sort((p, q) => p - q);
        // A zone with no rib found on this axis has no evidence there (median 0 = not checked): it then rests
        // on the other axis's 50% rule, the fiducial and the 3 mm stability re-read.
        return { exp, n: mine.length, med: mine.length ? Math.abs(mine[Math.floor(mine.length / 2)]) : 0 };
      });
    const zx = zoneStats(mx, xs, rowsY, true);
    const zy = zoneStats(my, ys, colsX, false);
    const median = (v: number[]) => (v.length ? [...v].sort((p, q) => p - q)[Math.floor(v.length / 2)] : Infinity);
    const axisOk = (got: { v: number }[], exp: number) => got.length >= RIBS_ON_GRID_MIN_AXIS * exp && median(got.map((m) => Math.abs(m.v))) <= RIBS_ON_GRID_MAX_SHIFT;
    const onGrid =
      !absent &&
      ax.beyond + ay.beyond < RIBS_DISPLACED_SHARE * expected &&
      axisOk(mx, ax.exp) &&
      axisOk(my, ay.exp) &&
      zx.every((a, k) => {
        const b = zy[k];
        return a.med <= RIBS_ON_GRID_MAX_SHIFT && b.med <= RIBS_ON_GRID_MAX_SHIFT && (a.n >= RIBS_ON_GRID_MIN_SHARE * a.exp || b.n >= RIBS_ON_GRID_MIN_SHARE * b.exp);
      });
    const r = none(
      absent
        ? `only ${found} of ${expected} frame ribs found, none displaced within the cells: the ribs look absent or partly printed (frame layer 2 cut short?)`
        : onGrid
          ? `only ${found} of ${expected} frame ribs found (low contrast), but in every zone those found sit where the corners put them, and none further off`
          : `only ${found} of ${expected} frame ribs found where the corners put them (${ax.beyond + ay.beyond} more found further off): the corners are off by more than ${narrowSearch.toFixed(1)} mm, or the photo is blurry/low-contrast, so every zone is reported uncertain`,
      found,
      expected,
    );
    return absent ? { ...r, info: { ...r.info, ribsAbsent: true } } : onGrid ? { ...r, info: { ...r.info, ribsOnGrid: true } } : r;
  }
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const sc = Math.max(1, (b.x1 - b.x0) / 2);
  // Fit, drop outliers (> 1 mm off), refit.
  const robust = (pts: { x: number; y: number; v: number }[]) => {
    let f = fitBilinear(pts, cx, cy, sc);
    if (!f) return null;
    const keep = pts.filter((p) => Math.abs(p.v - f!(p.x, p.y)) <= 1);
    if (keep.length >= 4 && keep.length < pts.length) f = fitBilinear(keep, cx, cy, sc) ?? f;
    return f;
  };
  const fx = robust(mx);
  const fy = robust(my);
  if (!fx || !fy) return none("frame ribs found but the shift could not be fitted", found, expected);
  const res = [...mx.map((p) => Math.abs(p.v - fx(p.x, p.y))), ...my.map((p) => Math.abs(p.v - fy(p.x, p.y)))].sort((p, q) => p - q);
  const residualMm = res[Math.min(res.length - 1, Math.floor(res.length * 0.9))];
  let maxShiftMm = 0;
  for (const p of layout.patches) {
    const c = { x: (p.cell.x0 + p.cell.x1) / 2, y: (p.cell.y0 + p.cell.y1) / 2 };
    maxShiftMm = Math.max(maxShiftMm, Math.hypot(fx(c.x, c.y), fy(c.x, c.y)));
  }
  if (maxShiftMm > search + 0.5) return none(`the fitted lattice shift (${maxShiftMm.toFixed(1)} mm) exceeds the search range (${search.toFixed(1)} mm): the corners are too far off, so every zone is reported uncertain`, found, expected);
  // Absolute anchor: the lattice repeats every cell, so a whole-cell error
  // would also register. The band does not repeat: just outside each block
  // edge (band) must be darker than just inside (the first patches).
  const band = layout.params.band;
  const outerA = band - 0.3;
  // From past half a rib: on a whole-cell error a seam's rib sits right outside the supposed edge.
  const outerB = Math.max(Math.min(1.2, band / 2), (layout.params.rib ?? 0) / 2 + 0.3);
  if (outerA > outerB + 0.2) {
    // Per side and per cell along it: a torn sheet loses its band in places (real v1.5.3 photo of 2026-12-19:
    // two front patches crumpled over the front band, part of it missing), while a whole-cell error moves
    // the whole side. A side counts when most of its cells show the band.
    const sides: { name: string; pos: number; out: number; vertical: boolean; spans: number[][] }[] = [
      { name: "left", pos: b.x0, out: -1, vertical: true, spans: rowsY },
      { name: "right", pos: b.x1, out: 1, vertical: true, spans: rowsY },
      { name: "front", pos: b.y0, out: -1, vertical: false, spans: colsX },
      { name: "back", pos: b.y1, out: 1, vertical: false, spans: colsX },
    ];
    // Band cuts (v1.5.1) are one layer thick: leave them (and 0.5 mm around) out of the band sample.
    const cuts = layout.frame?.bandCuts ? [...layout.frame.bandCuts.layer1, ...layout.frame.bandCuts.layer2] : [];
    // Side cuts (left/right band) are wider than tall; front/back cuts are taller than wide (bandCut < band).
    const inCut = (vertical: boolean, a: number) =>
      cuts.some((c) => (vertical ? c.x1 - c.x0 > c.y1 - c.y0 && a > c.y0 - 0.5 && a < c.y1 + 0.5 : c.y1 - c.y0 > c.x1 - c.x0 && a > c.x0 - 0.5 && a < c.x1 + 0.5));
    // Zone segments along a side: the zone (column of zones for the front/back sides, row for left/right) holding each cell.
    const segOf = (vertical: boolean, s0: number, s1: number) => {
      const m = (s0 + s1) / 2;
      const z = layout.zones.find((q) => (vertical ? m >= q.rect.y0 && m < q.rect.y1 : m >= q.rect.x0 && m < q.rect.x1));
      return z ? (vertical ? z.zy : z.zx) : -1;
    };
    const median = (v: number[]) => [...v].sort((p, q) => p - q)[Math.floor((v.length - 1) / 2)];
    // Band and inner levels per cell along a side, with the supposed edge moved `inward` mm into the block.
    const cellLevels = (pos: number, out: number, vertical: boolean, spans: number[][], inward: number) => {
      const cells: { s0: number; s1: number; band: number; inner: number; bandScreen: number; innerScreen: number }[] = [];
      for (const [s0, s1] of [...spans].sort((p, q) => p[0] - q[0])) {
        const edge = pos - out * inward;
        // One cell in, the sample stays inside the first cell (a band wider than a patch would reach the true band).
        const tMax = inward > 0 ? Math.min(outerA, inward - 0.5) : outerA;
        let bandSum = 0;
        let inSum = 0;
        let nb = 0;
        let ni = 0;
        let tb = 0;
        let ti = 0;
        let sb = 0;
        let si = 0;
        // Clear of the seam ribs at the cell's ends.
        for (let a = s0 + rib + 0.5; a <= s1 - rib - 0.5; a += 0.5) {
          const ex = vertical ? edge : a;
          const ey = vertical ? a : edge;
          const d = { dx: fx(ex, ey), dy: fy(ex, ey) };
          if (!inCut(vertical, a)) {
            for (let t = outerB; t <= tMax; t += step) {
              const v = vertical ? at(edge + out * t + d.dx, a + d.dy) : at(a + d.dx, edge + out * t + d.dy);
              tb++;
              if (!Number.isNaN(v)) {
                bandSum += v;
                nb++;
                if (screenAt) sb += vertical ? screenAt(edge + out * t, a) : screenAt(a, edge + out * t);
              }
            }
          }
          for (let t = rib + 0.5; t <= rib + 3; t += step) {
            const v = vertical ? at(edge - out * t + d.dx, a + d.dy) : at(a + d.dx, edge - out * t + d.dy);
            ti++;
            if (!Number.isNaN(v)) {
              inSum += v;
              ni++;
              if (screenAt) si += vertical ? screenAt(edge - out * t, a) : screenAt(a, edge - out * t);
            }
          }
        }
        // A cell whose band lies (mostly) outside the rectified image cannot be checked.
        if (!tb || nb < tb / 2 || ni < ti / 2) continue;
        cells.push({ s0, s1, band: bandSum / nb, inner: inSum / ni, bandScreen: screenAt ? bandSum / sb : NaN, innerScreen: screenAt ? inSum / si : NaN });
      }
      return cells;
    };
    // Voted per zone segment, on the medians of its cells (council B, PR #20): a zone's row or column holds every
    // offset once, so a patch row passed off as the band (whole-cell error) shows little median contrast whatever
    // the offsets' brightness order. Per cell it did not: the Latin squares put the next offset up beside each cell
    // in (n-1)/n of a column, so patches ~8 % brighter per offset step let a misplaced side pass 9/12 cells.
    const vote = (vertical: boolean, spans: number[][], cells: { s0: number; s1: number; band: number; inner: number; bandScreen: number; innerScreen: number }[], below: number, floor: number, orAbove = Infinity, screenCounts = false) => {
      const segs = new Map<number, { band: number[]; inner: number[]; bandScreen: number[]; innerScreen: number[]; cells: number }>();
      for (const [s0, s1] of spans) {
        const key = segOf(vertical, s0, s1);
        const seg = segs.get(key) ?? { band: [], inner: [], bandScreen: [], innerScreen: [], cells: 0 };
        seg.cells++;
        segs.set(key, seg);
      }
      for (const c of cells) {
        const seg = segs.get(segOf(vertical, c.s0, c.s1))!;
        seg.band.push(c.band);
        seg.inner.push(c.inner);
        seg.bandScreen.push(c.bandScreen);
        seg.innerScreen.push(c.innerScreen);
      }
      let good = 0;
      const ratios: number[] = [];
      const inners: number[] = [];
      const bandScreens: number[] = [];
      const innerScreens: number[] = [];
      for (const seg of segs.values()) {
        if (seg.band.length < Math.ceil(seg.cells / 2)) continue;
        const ratio = median(seg.band) / median(seg.inner);
        ratios.push(ratio);
        inners.push(median(seg.inner));
        bandScreens.push(median(seg.bandScreen));
        innerScreens.push(median(seg.innerScreen));
        if ((ratio < below && ratio >= floor) || ratio > orAbove || (screenCounts && ratio > BAND_INSIDE_SCREEN_RATIO && median(seg.bandScreen) >= BAND_SCREEN_LEVEL)) good++;
      }
      const tested = ratios.length;
      // Too few segments in view: not tested. (rectify clamps to the photo's edge pixels, so a band cropped out of
      // the photo is compared on copied border pixels rather than skipped: "not in view" is rare.)
      const inView = tested >= Math.max(1, segs.size / 2);
      return { good, tested, inView, ok: inView && good >= BAND_SIDE_MIN_SHARE * tested, ratios, inners, bandScreens, innerScreens };
    };
    // At the fitted edge the band must also be plausibly plastic (council B round 3): past a misplaced edge the inner
    // sample can be bare screen, the gap between the true and the supposed edge, and a dark object beyond it then
    // reads far darker than a printed band.
    const result = sides.map(({ name, pos, out, vertical, spans }) => {
      const cells = cellLevels(pos, out, vertical, spans, 0);
      return { name, pos, out, vertical, spans, cells, ...vote(vertical, spans, cells, 1 - BAND_MIN_CONTRAST, BAND_MIN_RATIO) };
    });
    // And the first cell inside the fitted edge must be plastic (council B round 5): past an edge misplaced outward
    // the sheet has ended there, so most of that side's inner samples are bare screen, well above the other sides'
    // first patches (synthetic 1.32× the median; real photos 0.80–1.05, a torn segment 1.23, never a majority), and
    // at the screen's own level where `screenRing` measured it (real ≤ 0.88; council A' round 4: a lighter filament
    // brings plastic within 1.2× of the screen, so a ratio to the plastic alone is not enough). A
    // partly torn or shadowed true band one cell in reads between "band" and "bare screen", so the inside vote below
    // cannot catch that case alone.
    // The reference is the first PATCHES' level: cells at the screen's own level (missing / see-through patches, or
    // the bare screen past a misplaced edge) are left out (council B round 7: with ~40 % of the too-high patches
    // peeled, the median of all cells was bare screen, the misplaced side never read brighter, wrong sign in 8 zones).
    const allCells = result.flatMap((r) => r.cells);
    const plasticCells = ring ? allCells.filter((c) => c.innerScreen < BAND_SCREEN_LEVEL) : allCells;
    const refCells = plasticCells.length >= allCells.length / 4 ? plasticCells : allCells;
    const innerLevel = median(refCells.map((c) => c.inner));
    // The patches' own illumination: a log-linear plane over the reference cells' inner levels, refitted twice
    // without the cells above 1.07× it, so a light ramp across the sheet does not lower the misplaced side's bare
    // screen to the sheet-wide median (council B round 7: the raw floor let a 20–30 % ramp through, less with
    // lighter plastic). Used only where it is below the median: patches brighter in one zone column tilt it too
    // (the round-6 "screen falling to 0.85" test).
    const sw = layout.sheet.x1 - layout.sheet.x0;
    const scx = (layout.sheet.x0 + layout.sheet.x1) / 2, scy = (layout.sheet.y0 + layout.sheet.y1) / 2;
    const cellTerms = new Map<object, number[]>();
    for (const r of result)
      for (const c of r.cells) {
        const m = (c.s0 + c.s1) / 2;
        const [x, y] = r.vertical ? [r.pos, m] : [m, r.pos];
        cellTerms.set(c, [1, (x - scx) / sw, (y - scy) / sw]);
      }
    const fitCells = (cs: typeof allCells) => leastSquares(cs.map((c) => cellTerms.get(c)!), cs.map((c) => Math.log(c.inner)));
    let planeCells = refCells;
    let plane = fitCells(planeCells);
    const planeAt = (c: (typeof allCells)[number]) =>
      plane ? Math.exp(cellTerms.get(c)!.reduce((a, t, k) => a + t * plane![k], 0)) : innerLevel;
    for (let it = 0; it < 2 && plane; it++) {
      const kept = planeCells.filter((c) => c.inner <= BAND_INNER_RAW_MIN * planeAt(c));
      if (kept.length < allCells.length / 4) break;
      planeCells = kept;
      plane = fitCells(planeCells);
    }
    // A cell is bare screen when brighter than the other sides' first patches AND (when measured) at the screen's
    // own level: either alone falsely refused correct sheets (a 40 % light ramp put one side at 1.19× the plain
    // median; a 0.7× grey surround makes the ring read low on two sides). Counted per cell, not per segment: past a misplaced
    // edge every cell is bare, while too-high patches peeled along a correct edge left 50–58 % (the 40 %-missing
    // test, a whole sheet refused per segment).
    // With a ring the relative part is only a lower raw floor (council B round 6: a 20 % light ramp toward the
    // misplaced side lowered the median until that side's bare screen read exactly 1.15×; council A' round 6: a
    // relative test in screen units instead let a 0.8× surround behind the back side lift every side's plastic,
    // 6/6 zones wrong).
    type Cell = (typeof result)[number]["cells"][number];
    // A ring from two sides only predicts the screen across them without curvature (council B round 9: a screen
    // 10–15 % dimmer mid-sheet than along the front and back put the misplaced side's bare screen at 0.88 of the
    // prediction, wrong sign in 7 zones): a raw 1.15× rule against min(median, plane) applies as well, so it
    // refuses whatever the no-ring rule refused.
    const rawLevel = median(allCells.map((c) => c.inner));
    const bareCell = (c: Cell) =>
      ring
        ? (c.innerScreen >= BAND_SCREEN_LEVEL && c.inner > BAND_INNER_RAW_MIN * Math.min(innerLevel, planeAt(c))) || (partialRing && c.inner > BAND_INNER_SCREEN_RATIO * Math.min(rawLevel, innerLevel, planeAt(c)))
        : c.inner > BAND_INNER_SCREEN_RATIO * innerLevel;
    // Share of the cells that are bare OR show the band: a cell failing both is something else lying there, and
    // counting it let a dark object over one zone row of three hide the misplaced edge (council A' round 5: 8/12
    // bare, wrong sign in 7 zones).
    const showsBand = (c: Cell) => c.band / c.inner < 1 - BAND_MIN_CONTRAST && c.band / c.inner >= BAND_MIN_RATIO;
    const screenInside = new Set(
      result
        .filter((r) => {
          const bare = r.cells.filter(bareCell).length;
          const counted = r.cells.filter((c) => bareCell(c) || showsBand(c)).length;
          return counted > 0 && bare >= BAND_BARE_CELL_SHARE * counted;
        })
        .map((r) => r.name),
    );
    for (const r of result) if (screenInside.has(r.name)) r.ok = false;
    // The alternative, tested directly (council B round 2): on a whole-cell error the true band lies one cell inside
    // some side. A median of 4 cells moves a whole offset rank when one cell is off, so one defect could still pass a
    // patch row as the band; the true band one cell in shows whatever the defects at the edge. A segment there counts
    // when it is darker than half the weakest passing side's band contrast (in log, so a photo's tone curve scales
    // both: council A' round 2, photo #12 at gamma 1.7 was refused at a fixed 0.92), or when it shows bare screen
    // where the first patches should be (> `BAND_INSIDE_TORN_RATIO`): a torn-off true band (council B rounds 3–4,
    // the band torn on 2 or 3 of 3 segments of that side defeated the vote; real photos read ≤ 1.07 one cell in).
    // With the screen ring measured, a segment whose band sample is at the screen's own level counts too (council A'
    // round 4: patches 12 % lighter put a torn band at 1.19× them). A majority of segments refuses.
    const passing = result.filter((r) => r.ok).map((r) => median(r.ratios));
    const weakest = passing.length ? Math.max(...passing) : 1 - BAND_MIN_CONTRAST;
    const insideBand = Math.min(1 - BAND_MIN_CONTRAST, Math.sqrt(weakest));
    const inside = result.filter(({ pos, out, vertical, spans }) => vote(vertical, spans, cellLevels(pos, out, vertical, spans, layout.patch), insideBand, 0, BAND_INSIDE_TORN_RATIO, true).ok);
    const tested = result.filter((r) => r.inView);
    const failed = tested.filter((r) => !r.ok);
    // Every side in view: past a misplaced edge the sheet may end, and the dark surround would pass for the band.
    // No side is excused: with wide ribs a whole-cell error can leave the opposite side's band check passing
    // (rib 5.4, band 4.2, one cell toward the front: back 12/12 cells, front 1/12, per-cell vote).
    if (inside.length) {
      return none(`the frame's outer band is not where the lattice fit puts it (it shows one patch inside the ${inside.map((r) => r.name).join(" and ")} edge): the corners are off by a whole patch, or several patches next to that edge are missing, so every zone is reported uncertain`, found, expected);
    }
    if (tested.length < 2 || failed.length) {
      const detail = result.map((r) => `${r.name} ${r.inView ? `${r.good}/${r.tested}${screenInside.has(r.name) ? " (bare screen inside the edge)" : ""}` : "not in view"}`).join(", ");
      return none(`the frame's outer band is not where the lattice fit puts it (${tested.length - failed.length} of ${tested.length} sides; zone segments showing the band: ${detail}): the corners are probably off by a whole patch or more${screenInside.size ? ", or the patches along that edge are missing" : ""}, so every zone is reported uncertain`, found, expected);
    }
  }
  const info: LatticeRegistration = { found, expected, maxShiftMm: round3(maxShiftMm), residualMm: round3(residualMm), applied: true, note: null };
  if (residualMm > 1) info.note = `frame ribs deviate up to ${residualMm.toFixed(1)} mm from a smooth fit (lens distortion or a warped sheet?): check the annotated image`;
  return { field: (x, y) => ({ dx: fx(x, y), dy: fy(x, y) }), info };
}

/** A pixel this much (per cent of the median patch brightness) above the clean sheet is a light leak (speck). */
const SPECK_LEVEL = 11;

/**
 * Dark-side texture (mid units) tolerated above the "no ridge" baseline: a
 * first layer squished a little shows its extrusion lines against the light
 * without ploughing. On the real framed backlit print (test #12) the clean
 * patches read 0.4-0.8 and patches the owner saw as glass-smooth up to ~1.6.
 */
const RIDGE_TEXTURE_MARGIN = 0.2;

/** Per-patch features on the rectified sheet; background estimates only use patch pixels. */
export function patchScores(rect: RgbaImage, layout: LadderLayout, shift: ShiftField | null = null, ring: ScreenRing | null = null, info?: { ambiguousScreen?: boolean; screen?: number }): PatchScore[] {
  const S = rect.width;
  const N = S * S;
  const L = luma(rect);
  const mask = new Float32Array(N);
  // Only the part of each patch clear of the frame's band and ribs is read,
  // FRAME_WINDOW_MARGIN mm (at most 30% of each side) away from the ribs so a
  // 1-2 mm misregistration of the corners does not reach the darker two-layer
  // lattice (and the lattice registration moves the windows to where the ribs
  // really are); without a frame, the central 70%.
  const moved = (r: Rect): Rect => {
    if (!shift) return r;
    const d = shift((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2);
    return { x0: r.x0 + d.dx, x1: r.x1 + d.dx, y0: r.y0 + d.dy, y1: r.y1 + d.dy };
  };
  const windows = layout.patches.map((s) => (layout.frame ? frameWindow(layout, moved(s.clear), S) : rectPx(layout, s.clear, S, 0.15, 0.15)));
  // Missing patches (peeled off, never stuck, dragged away): the window shows the
  // bare screen. Compare each window with the plastic level (a low percentile
  // of the window medians: most patches are present) and the screen level (the
  // brightest pixels); a window mostly brighter than halfway is empty.
  const missing = missingWindows(L, S, windows, ring);
  const stats = windowStats(L, S, windows, ring);
  if (info) {
    info.ambiguousScreen = stats.ambiguous;
    info.screen = ring ? ring(0, 0) : stats.screen;
  }
  windows.forEach((wdw, idx) => {
    if (missing[idx]) return; // an empty window must not set the background or the median of the others
    for (let y = wdw.y0; y < wdw.y1; y++) mask.fill(1, y * S + wdw.x0, y * S + wdw.x1);
  });
  const pxPerMm = (S - 1) / (layout.sheet.x1 - layout.sheet.x0);
  const pxPerMmY = (S - 1) / (layout.sheet.y1 - layout.sheet.y0);
  const masked = (src: Float32Array, r: number) => {
    const LM = new Float32Array(N);
    for (let i = 0; i < N; i++) LM[i] = src[i] * mask[i];
    const num = boxBlur(LM, S, S, r);
    const den = boxBlur(mask, S, S, r);
    for (let i = 0; i < N; i++) num[i] = den[i] > 1e-6 ? num[i] / den[i] : src[i];
    return num;
  };
  const bgR = Math.max(4, Math.round(4.8 * pxPerMm));
  const midR = Math.max(2, Math.round(0.6 * pxPerMm));
  const bg = masked(L, bgR);
  const sample: number[] = [];
  for (let i = 0; i < N; i += 7) if (mask[i]) sample.push(L[i]);
  sample.sort((a, b) => a - b);
  const med = Math.max(1, sample[Math.floor(sample.length / 2)] ?? 128);
  const k = med / 100;
  // Ridge texture is read with the light leaks clipped to the speck level:
  // bright specks lift the local background, so the plain sheet between them
  // would otherwise read as a dark (ridged) texture and a gapped patch (too
  // high) would also score as ridged (too close). Seen on the real framed
  // backlit print (test #12): gap patches read 2-6 ridge units.
  const Lc = new Float32Array(N);
  for (let i = 0; i < N; i++) Lc[i] = Math.min(L[i], Math.max(bg[i], med) + SPECK_LEVEL * k);
  const bgC = masked(Lc, bgR);
  const midC = masked(Lc, midR);
  const raw = layout.patches.map((_, idx) => {
    const wdw = windows[idx];
    let n = 0,
      speck = 0,
      mid2 = 0;
    for (let y = wdw.y0; y < wdw.y1; y++) {
      for (let x = wdw.x0; x < wdw.x1; x++) {
        const i = y * S + x;
        n++;
        // Light leaks are brighter than the clean sheet, not just than a
        // darker (ridged) neighbourhood: ridge crests must not count.
        if ((L[i] - Math.max(bg[i], med)) / k > SPECK_LEVEL) speck++;
        const dm = (midC[i] - bgC[i]) / k;
        // Ridges are dark bands: only the dark side counts (leaks are bright).
        if (dm < 0) mid2 += dm * dm;
      }
    }
    n = Math.max(1, n);
    return { speck: (100 * speck) / n, mid: Math.sqrt(mid2 / n) };
  });
  // The ladder is self-calibrating: patches with a few light leaks were
  // printed a little too high, so they have no ridges; their dark-side texture
  // is this photo's "no ridge" baseline (the uniform-sheet classifier
  // hard-codes it as 0.9). Without such patches, fall back to 0.9.
  const smooth = raw.filter((f) => f.speck >= 0.3 && f.speck <= 5).map((f) => f.mid).sort((x, y) => x - y);
  const base = smooth.length >= 3 ? Math.min(0.9, smooth[Math.floor(smooth.length / 2)] + 0.1) : 0.9;
  return layout.patches.map((s, idx) => {
    if (missing[idx]) return { name: s.name, offset: s.offset, i: s.i, j: s.j, score: MISSING_SCORE, gap: MISSING_SCORE, ridge: 0, missing: true };
    const f = raw[idx];
    // A few stray bright pixels (dust, glare) are not a gap.
    const gap = Math.max(0, f.speck - 0.3) / 3;
    const ridge = Math.max(0, f.mid - base - RIDGE_TEXTURE_MARGIN) / 0.8;
    const texture = windowTexture(L, S, windows[idx], { x: pxPerMm, y: pxPerMmY }, (stats.plastic > 0 ? stats.plastic : stats.medians[idx]) / stats.gain[idx]);
    const level = stats.lit ? (stats.medians[idx] - stats.plastic) / Math.max(1, stats.screen - stats.plastic) : 0;
    const bright = stats.plastic > 0 ? stats.medians[idx] / stats.plastic : 1;
    return {
      name: s.name,
      offset: s.offset,
      i: s.i,
      j: s.j,
      score: 0, // set by the zone reading (textureZone)
      ...(texture === null ? {} : { texture: round3(texture) }),
      level: round3(level),
      bright: round3(bright),
      gap: round3(gap),
      ridge: round3(ridge),
    };
  });
}

/** A window is empty when more than this share of its pixels is closer to the screen than to the plastic. */
const MISSING_SHARE = 0.6;

type Win = { x0: number; x1: number; y0: number; y1: number };

/**
 * The bright class of window medians is bare screen only when its pixel roughness is at most this share of the
 * dark class's (bare screen shows only sensor/JPEG noise; synthetic: missing patches 0.12–0.23 under 0–20%
 * illumination gradients; a 0.6–0.75 shadow or a dimmed 3×3 block over present patches 0.93–1.68; the real
 * photos' brighter windows are ROUGHER, 1.2–3.3).
 */
const SCREEN_ROUGHNESS_SHARE = 0.5;

/** Screen brightness predicted at a point of the rectified sheet (x, y = pixel / size − 0.5; back at y = −0.5). */
export type ScreenRing = (x: number, y: number) => number;

/** A window whose median is below this share of the screen predicted there is plastic (bare screen reads ~1). */
const RING_PLASTIC_RATIO = 0.85;

/**
 * The lit screen just outside the sheet (2–5 mm beyond its outline, 48 positions per side), fitted with a smooth
 * log-quadratic surface (1, x, y, x², y²) and used inside the sheet as the bare-screen level: a missing patch is
 * compared with the screen it actually shows instead of a level guessed from the windows. Samples darker than the
 * fit (the bezel, an object on the screen, the band's rim) are dropped, 4 passes, after a first cut at 0.6× the
 * 90th percentile. null (the windows are used, as
 * before) when fewer than `minSides` sides keep 12 positions each — a tightly cropped photo. With 2 sides (the band
 * check's fallback) the fit has no curvature across them.
 */
export function screenRing(image: RgbaImage, corners: SheetCorners, size: number, layout: LadderLayout, minSides = 3): ScreenRing | null {
  const s = size - 1;
  const h = solveHomography(
    [
      { x: 0, y: 0 },
      { x: s, y: 0 },
      { x: s, y: s },
      { x: 0, y: s },
    ],
    [corners.backLeft, corners.backRight, corners.frontRight, corners.frontLeft],
  );
  if (!h) return null;
  const W = image.width;
  const H = image.height;
  const d = image.data;
  const lum = (x: number, y: number) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 1 || yi < 1 || xi + 1 >= W || yi + 1 >= H) return NaN;
    let t = 0;
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const i = ((yi + dy) * W + xi + dx) * 4;
        t += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      }
    return t / 9;
  };
  const pxX = s / (layout.sheet.x1 - layout.sheet.x0);
  const pxY = s / (layout.sheet.y1 - layout.sheet.y0);
  const pts: { x: number; y: number; v: number; side: number }[] = [];
  for (let side = 0; side < 4; side++)
    for (let j = 0; j < 48; j++) {
      const f = 0.03 + (0.94 * j) / 47;
      const vals: number[] = [];
      let px = 0;
      let py = 0;
      for (const mm of [2, 3, 4, 5]) {
        // 0 back, 1 right, 2 front, 3 left.
        const x = side === 1 ? s + mm * pxX : side === 3 ? -mm * pxX : f * s;
        const y = side === 0 ? -mm * pxY : side === 2 ? s + mm * pxY : f * s;
        const p = applyHomography(h, { x, y });
        const v = lum(p.x, p.y);
        if (Number.isFinite(v)) vals.push(v);
        px = x;
        py = y;
      }
      if (vals.length < 2) continue;
      vals.sort((a, b) => a - b);
      pts.push({ x: px / size - 0.5, y: py / size - 0.5, v: Math.log(Math.max(1, vals[vals.length >> 1])), side });
    }
  if (pts.length < 36) return null;
  // Two sides only (the band check's fallback): no curvature across them.
  const basis = (sides: number[]): ((x: number, y: number) => number[]) =>
    sides.length > 2 ? RING_FULL : sides.every((k) => k % 2 === 0) ? RING_ALONG_X : sides.every((k) => k % 2 === 1) ? RING_ALONG_Y : RING_PLANE;
  let terms = RING_FULL;
  // The screen is the brightest thing around the sheet: start from the samples within 0.6× of the 90th percentile
  // (a black bezel along one side would otherwise bend the whole fit, real photo B).
  const top = percentile(pts.map((p) => p.v).sort((a, b) => a - b), 0.9);
  let keep = pts.map((p) => p.v >= top + Math.log(0.6));
  let coef: number[] | null = null;
  for (let it = 0; it < 4; it++) {
    const use = pts.filter((_, i) => keep[i]);
    const sides = [0, 1, 2, 3].filter((k) => use.filter((p) => p.side === k).length >= 12);
    if (sides.length < minSides) return null;
    terms = basis(sides);
    coef = leastSquares(use.map((p) => terms(p.x, p.y)), use.map((p) => p.v));
    if (!coef) return null;
    const c = coef;
    const res = pts.map((p) => p.v - terms(p.x, p.y).reduce((a, t, k) => a + t * c[k], 0));
    const kept = res.filter((_, i) => keep[i]).map(Math.abs).sort((a, b) => a - b);
    const spread = Math.max(0.02, 2.5 * kept[kept.length >> 1]);
    keep = res.map((r, i) => r > -spread && r < 2 * spread && pts[i].v >= top + Math.log(0.6));
  }
  const use = pts.filter((_, i) => keep[i]);
  const sides = [0, 1, 2, 3].filter((k) => use.filter((p) => p.side === k).length >= 12);
  if (sides.length < minSides) return null;
  // The last pass may have gained or lost a side: the returned fit must use the basis of the sides it keeps.
  if (basis(sides) !== terms) {
    terms = basis(sides);
    coef = leastSquares(use.map((p) => terms(p.x, p.y)), use.map((p) => p.v));
    if (!coef) return null;
  }
  const c = coef!;
  return (x, y) => Math.exp(terms(x, y).reduce((a, t, k) => a + t * c[k], 0));
}

const RING_FULL = (x: number, y: number) => [1, x, y, x * x, y * y];
const RING_ALONG_X = (x: number, y: number) => [1, x, y, x * x];
const RING_ALONG_Y = (x: number, y: number) => [1, x, y, y * y];
const RING_PLANE = (x: number, y: number) => [1, x, y];

/** Least squares by the normal equations (Gaussian elimination, partial pivoting); null when singular. */
function leastSquares(rows: number[][], v: number[]): number[] | null {
  const m = rows[0]?.length ?? 0;
  const A = Array.from({ length: m }, () => Array<number>(m + 1).fill(0));
  rows.forEach((r, i) => {
    for (let a = 0; a < m; a++) {
      for (let b = 0; b < m; b++) A[a][b] += r[a] * r[b];
      A[a][m] += r[a] * v[i];
    }
  });
  for (let i = 0; i < m; i++) {
    let best = i;
    for (let j = i + 1; j < m; j++) if (Math.abs(A[j][i]) > Math.abs(A[best][i])) best = j;
    [A[i], A[best]] = [A[best], A[i]];
    if (Math.abs(A[i][i]) < 1e-12) return null;
    for (let j = 0; j < m; j++) {
      if (j === i) continue;
      const f = A[j][i] / A[i][i];
      for (let k = i; k <= m; k++) A[j][k] -= f * A[i][k];
    }
  }
  return A.map((r, i) => r[m] / r[i]);
}

/**
 * Window medians and per-window illumination gains, the plastic level (25th percentile of the medians, of the
 * dark class when the windows split into plastic and bare screen) and the screen level (brightest pixels).
 *
 * The backlight is not even: a gradient of a few % across the sheet made a fixed brightness rule on the window
 * medians miss 552 of 576 missing patches (council round 5), and a shadow over present patches made it call
 * 128 of 144 missing (round 4). So: fit a log-linear illumination plane to the window medians, split the
 * residuals in two (least squares), refit the plane on the bright class and split again. The split counts only
 * when the bright class is clearly brighter AND texture-poor (bare screen, `SCREEN_ROUGHNESS_SHARE`); then every
 * window is normalised by the screen's illumination plane (`gain`). Otherwise the windows are one class, gain 1:
 * exactly the plain 25th percentile (no real photo so far splits).
 */
/** Log-brightness slope (per sheet width or depth) of the windows relative to the screen ring above which the ring's
 *  shape is corrected from the windows themselves (real photos: ≤ 0.093). */
export const RING_TILT_LIMIT = 0.15;
/** Lit-screen brightness (0–255) below which the photo is refused as too dark (real photos: ~246). */
export const LADDER_MIN_SCREEN_LEVEL = 100;
/** A zone with more missing patches than this share cannot support a global shift (a torn zone hides its own error;
 *  council round 9: a 2×2 tear at exactly 25 % still gave "raise ≥ 0.02" over a −0.05…−0.12 pit, so none). */
export const GLOBAL_SHIFT_MAX_MISSING = 0;
/** Largest texture ratio between patches of one offset in a zone that still supports a global shift. */
export const GLOBAL_SHIFT_MAX_SPREAD = 3;

function windowStats(L: Float32Array, S: number, windows: Win[], ring: ScreenRing | null = null) {
  const medians: number[] = [];
  const rough: number[] = [];
  const cx: number[] = [];
  const cy: number[] = [];
  for (const w of windows) {
    const v: number[] = [];
    let dsum = 0;
    let dn = 0;
    for (let y = w.y0; y < w.y1; y += 2)
      for (let x = w.x0; x < w.x1; x += 2) {
        v.push(L[y * S + x]);
        if (y + 2 < w.y1 && x + 2 < w.x1) {
          dsum += Math.abs(L[y * S + x] - L[(y + 2) * S + x]) + Math.abs(L[y * S + x] - L[y * S + x + 2]);
          dn += 2;
        }
      }
    v.sort((a, b) => a - b);
    const m = v.length ? v[v.length >> 1] : 0;
    medians.push(m);
    rough.push(dn ? dsum / dn / Math.max(1, m) : 0);
    cx.push((w.x0 + w.x1) / 2 / S - 0.5);
    cy.push((w.y0 + w.y1) / 2 / S - 0.5);
  }
  const n = windows.length;
  const gain = Array<number>(n).fill(1);
  if (!n) return { medians, gain, plastic: 0, screen: 0, lit: false, ringPlastic: null, ref: 0, screenRatio: 1, ambiguous: false };
  const logs = medians.map((m) => Math.log(Math.max(1, m)));
  if (ring) {
    // The screen around the sheet (screenRing) gives the illumination's SHAPE (`gain`) and the screen's level;
    // the windows are split in two on their brightness relative to it (no roughness test: council round 6, ±9
    // sensor noise made bare screen as rough as plastic, 0 of 108 missing found). The bright class is bare screen
    // when it is clearly brighter than the dark one AND at least `RING_PLASTIC_RATIO` of the screen predicted
    // there — a shadow over present patches splits too, but its bright class is plastic, far below the screen.
    // The ring's level is not trusted alone: a screen dimmer at the sheet's edge than under it (council round 7:
    // 12 % falloff in the outer 55 px) put every missing window above the predicted screen and every plastic one
    // too, so a fixed "below 0.85 × screen = plastic" rule found no plastic and nothing missing.
    const ref = ring(0, 0);
    let ratio = medians.map((m, i) => m / ring(cx[i], cy[i]));
    for (let i = 0; i < n; i++) gain[i] = ref / ring(cx[i], cy[i]);
    const md = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1];
    const classify = () => {
      const b = n >= 4 ? splitTwo(ratio.map((r) => Math.log(Math.max(1e-6, r)))) : Array<boolean>(n).fill(false);
      const d = ratio.filter((_, i) => !b[i]);
      const r = ratio.filter((_, i) => b[i]);
      const ok = d.length > 0 && r.length > 0 && md(r) >= RING_PLASTIC_RATIO && md(r) > md(d) * 1.15 + 8 / Math.max(1, ref);
      return { bright: b, dR: d, bR: r, split: ok };
    };
    // The ring is sampled 2–5 mm OUTSIDE the sheet; a surround brighter or darker than the screen behind the sheet
    // on some sides (a grey bezel or desk edge, glow; council round 7: 0.62–0.85× on two sides called up to 123
    // present patches missing, 1.43× hid 38 missing ones and read +0.02 at truth −0.12) tilts its fit. The windows
    // themselves correct the tilt: within one class (plastic, or bare screen) their brightness relative to the
    // ring has no spatial trend (offsets are Latin squares), so a robust plane over the larger class is the ring's
    // error, removed before the windows are classified again.
    if (n >= 12) {
      const first = classify();
      const lr = ratio.map((r) => Math.log(Math.max(1e-6, r)));
      const nb = first.bright.filter(Boolean).length;
      // Only with a clear split: without one, missing patches clustered on one side are a "tilt" too (council
      // round 8: 72 missing in two columns under glare, slope 0.156 → 18 of them hidden, +0.02 at confidence 1).
      let use = first.split ? first.bright.map((b) => (nb * 2 > n ? b : !b)) : Array<boolean>(n).fill(false);
      let pl = fitPlane(lr, cx, cy, use);
      for (let it = 0; it < 2; it++) {
        const res = lr.map((v, i) => v - pl[0] - pl[1] * cx[i] - pl[2] * cy[i]);
        const a = res.filter((_, i) => use[i]).map(Math.abs).sort((p, q) => p - q);
        const lim = Math.max(0.02, 2.5 * 1.4826 * (a[a.length >> 1] ?? 0));
        const next = use.map((u, i) => u && Math.abs(res[i]) <= lim);
        if (next.filter(Boolean).length < Math.max(6, n / 4)) break;
        use = next;
        pl = fitPlane(lr, cx, cy, use);
      }
      // Only a clear error is corrected: on the real photos the plane is at most 0.093 per sheet width (plastic
      // thickness and the screen's own shape), the surround errors above 0.25–0.48.
      if (first.split && Math.max(Math.abs(pl[1]), Math.abs(pl[2])) > RING_TILT_LIMIT) {
        const tilt = cx.map((x, i) => Math.exp(pl[1] * x + pl[2] * cy[i]));
        ratio = ratio.map((r, i) => r / tilt[i]);
        for (let i = 0; i < n; i++) gain[i] /= tilt[i];
      }
    }
    const { dR, bR, split } = classify();
    const base = split ? dR : ratio;
    const plasticRatio = percentile([...base].sort((p, q) => p - q), 0.25);
    const norm = medians.map((m, i) => m * gain[i]);
    const all: number[] = [];
    windows.forEach((w, i) => {
      for (let y = w.y0; y < w.y1; y += 6) for (let x = w.x0; x < w.x1; x += 6) all.push(L[y * S + x] * gain[i]);
    });
    all.sort((a, b) => a - b);
    const screen = all[Math.min(all.length - 1, Math.floor(all.length * 0.995))];
    // Bare screen in a window is the ring's level, or the bright class's when that is brighter (edge falloff).
    const screenRatio = split ? Math.max(1, md(bR)) : 1;
    return { medians: norm, gain, plastic: plasticRatio * ref, screen, lit: screen > plasticRatio * ref * 1.15 + 8, ringPlastic: plasticRatio, ref, screenRatio, ambiguous: false };
  }
  const split = screenWindows(logs, rough, cx, cy);
  const screenClass = split && !split.ambiguous ? split : null;
  if (screenClass) {
    const pl = fitPlane(logs, cx, cy, screenClass.bright);
    for (let i = 0; i < n; i++) gain[i] = Math.exp(-(pl[1] * cx[i] + pl[2] * cy[i]));
  }
  const norm = medians.map((m, i) => m * gain[i]);
  const all: number[] = [];
  windows.forEach((w, i) => {
    for (let y = w.y0; y < w.y1; y += 6) for (let x = w.x0; x < w.x1; x += 6) all.push(L[y * S + x] * gain[i]);
  });
  all.sort((a, b) => a - b);
  const screen = all[Math.min(all.length - 1, Math.floor(all.length * 0.995))];
  const base = screenClass ? norm.filter((_, i) => !screenClass.bright[i]) : norm;
  const plastic = percentile([...base].sort((a, b) => a - b), 0.25);
  // No clearly brighter screen in view: nothing is missing.
  // A clear bright class that is not texture-poor: bare screen under noise, or plastic in a shadow — without the
  // screen around the sheet in view this cannot be told (council round 7: a crop to 8 px margins brought round 6's
  // ±9-noise inversion back, 0 of 108 missing, +0.02 at confidence 1): the reading is refused (`ambiguous`).
  return { medians: norm, gain, plastic, screen, lit: screen > plastic * 1.15 + 8, ringPlastic: null as number | null, ref: 0, screenRatio: 1, ambiguous: !!split?.ambiguous };
}

function percentile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/** Least-squares plane a + b·x + c·y through the values where `use` is set. */
function fitPlane(v: number[], x: number[], y: number[], use: boolean[]): [number, number, number] {
  let s1 = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0, sv = 0, svx = 0, svy = 0;
  v.forEach((t, i) => {
    if (!use[i]) return;
    s1++;
    sx += x[i];
    sy += y[i];
    sxx += x[i] * x[i];
    sxy += x[i] * y[i];
    syy += y[i] * y[i];
    sv += t;
    svx += t * x[i];
    svy += t * y[i];
  });
  if (s1 < 3) return [s1 ? sv / s1 : 0, 0, 0];
  // Solve the 3×3 normal equations (Cramer).
  const A = [[s1, sx, sy], [sx, sxx, sxy], [sy, sxy, syy]];
  const B = [sv, svx, svy];
  const det = (m: number[][]) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(A);
  if (Math.abs(D) < 1e-12) return [sv / s1, 0, 0];
  const col = (k: number) => A.map((r, i) => r.map((c, j) => (j === k ? B[i] : c)));
  return [det(col(0)) / D, det(col(1)) / D, det(col(2)) / D];
}

/** Two-class least-squares split of values; returns the bright-class mask. */
function splitTwo(v: number[]): boolean[] {
  const order = v.map((_, i) => i).sort((a, b) => v[a] - v[b]);
  const sv = order.map((i) => v[i]);
  const n = sv.length;
  const pre = [0];
  const pre2 = [0];
  for (const t of sv) {
    pre.push(pre[pre.length - 1] + t);
    pre2.push(pre2[pre2.length - 1] + t * t);
  }
  const sse = (a: number, b: number) => pre2[b] - pre2[a] - (pre[b] - pre[a]) ** 2 / (b - a);
  let best = 1;
  let bestSse = Infinity;
  for (let k = 1; k < n; k++) {
    const e = sse(0, k) + sse(k, n);
    if (e < bestSse) {
      bestSse = e;
      best = k;
    }
  }
  const bright = Array<boolean>(n).fill(false);
  for (let k = best; k < n; k++) bright[order[k]] = true;
  return bright;
}

/** The windows that are bare screen, when the medians (detrended) split clearly into plastic and screen. */
export function screenWindows(logs: number[], rough: number[], x: number[], y: number[]): { bright: boolean[]; ambiguous: boolean } | null {
  const n = logs.length;
  if (n < 4) return null;
  let bright = Array<boolean>(n).fill(true);
  for (let it = 0; it < 2; it++) {
    // Detrend by the plane of the (current) bright class: under a gradient the plain split follows the light.
    const pl = fitPlane(logs, x, y, bright);
    bright = splitTwo(logs.map((v, i) => v - pl[1] * x[i] - pl[2] * y[i]));
  }
  const pl = fitPlane(logs, x, y, bright);
  const res = logs.map((v, i) => v - pl[1] * x[i] - pl[2] * y[i]);
  const md = (v: number[]) => {
    const t = [...v].sort((a, b) => a - b);
    return t[t.length >> 1];
  };
  const dRes = res.filter((_, i) => !bright[i]);
  const bRes = res.filter((_, i) => bright[i]);
  if (!dRes.length || !bRes.length) return null;
  const d = Math.exp(md(dRes));
  const b = Math.exp(md(bRes));
  // The residuals keep the plane's intercept: d and b are brightness levels (at the sheet centre).
  const strong = b > d * 1.15 + 8;
  const tr = md(rough.filter((_, i) => bright[i])) / Math.max(1e-6, md(rough.filter((_, i) => !bright[i])));
  return strong ? { bright, ambiguous: tr > SCREEN_ROUGHNESS_SHARE } : null;
}

/** Windows that show (mostly) bare screen: the patch is missing (pixels normalised by the illumination gain). */
export function missingWindows(L: Float32Array, S: number, windows: Win[], ring: ScreenRing | null = null): boolean[] {
  const { plastic, screen, lit, gain, ringPlastic, ref, screenRatio } = windowStats(L, S, windows, ring);
  if (ring && ringPlastic !== null) {
    // Halfway between the plastic and the bare screen (both normalised to the centre). With no clear split the
    // plastic is the plain 25th percentile and a window must still be mostly brighter than halfway to the screen.
    const cut = ((ringPlastic + screenRatio) / 2) * ref;
    return windows.map((w, i) => {
      let n = 0;
      let bright = 0;
      for (let y = w.y0; y < w.y1; y += 2)
        for (let x = w.x0; x < w.x1; x += 2) {
          n++;
          if (L[y * S + x] * gain[i] > cut) bright++;
        }
      return n > 0 && bright / n > MISSING_SHARE;
    });
  }
  if (!lit) return windows.map(() => false);
  const half = (plastic + screen) / 2;
  return windows.map((w, i) => {
    let n = 0;
    let bright = 0;
    for (let y = w.y0; y < w.y1; y += 2)
      for (let x = w.x0; x < w.x1; x += 2) {
        n++;
        if (L[y * S + x] * gain[i] > half) bright++;
      }
    return n > 0 && bright / n > MISSING_SHARE;
  });
}

/**
 * Extrusion-line texture of a window: band-pass (TEXTURE_FINE_MM … TEXTURE_COARSE_MM) RMS of brightness
 * profiles taken across and along the rows of the rectified image (the ladder's patches are printed with
 * their lines along X, i.e. along the rows), each averaged over TEXTURE_STRIP_MM, as % of `level` (the
 * photo's plastic brightness: a mostly see-through gappy patch must not look smooth by being bright). Both failure modes are rough: too high = lines that did not merge (the screen shows between
 * them), too close = squish ridges/grooves and a thin film that shows the bed's texture; the right patch
 * is the smoothest (the coarse test's principle, coarseAnalyze.ts). Brightness alone is not used: a thin
 * over-squished patch leaks as much light as a gapped one (v1.5.3 print, photo B).
 */
export function windowTexture(
  L: Float32Array,
  S: number,
  w: { x0: number; x1: number; y0: number; y1: number },
  pxPerMm: number | { x: number; y: number },
  level: number,
): number | null {
  // The rectified image is square, so a non-square sheet has its own scale per axis (council round 3: a
  // tall, narrow sheet filtered its across-line profiles at the X scale, washed the 0.45 mm lines out and
  // read a slightly too-high nozzle as +0.03 at confidence 1).
  const pm = typeof pxPerMm === "number" ? { x: pxPerMm, y: pxPerMm } : pxPerMm;
  // The fine (noise) box must stay narrower than half a line pitch: a 3-px box at ~3 px per pitch cancels the
  // lines themselves (council round 4: a 210 mm bed at 6.7 px/mm read truth −0.04 as +0.01 at confidence 1).
  const fine = (scale: number) => Math.max(0, Math.min(Math.round(TEXTURE_FINE_MM * scale), Math.floor((LINE_PITCH_MM * scale) / 4 - 0.5)));
  const radii = (scale: number) => ({ lp: fine(scale), hp: Math.max(1, Math.round(TEXTURE_COARSE_MM * scale)), sw: Math.max(2, Math.round(TEXTURE_STRIP_MM * scale)) });
  const rx = radii(pm.x);
  const ry = radii(pm.y);
  const W = w.x1 - w.x0;
  const H = w.y1 - w.y0;
  if (H < Math.max(4 * ry.hp, ry.sw) || W < Math.max(4 * rx.hp, rx.sw) || !(level > 0)) return null;
  // Band-pass energy of 1-D profiles: `across` = along the image's columns (profiles across lines along X).
  const energy = (across: boolean) => {
    const len = across ? H : W;
    // Profiles across the lines run along Y (filter at the Y scale, strips along X at the X scale), and
    // the other way round along them.
    const { lp, hp } = across ? ry : rx;
    const sw = across ? rx.sw : ry.sw;
    const prof = new Float64Array(len);
    const pre = new Float64Array(len + 1);
    const avg = (i: number, r: number) => {
      const a = Math.max(0, i - r);
      const b = Math.min(len - 1, i + r);
      return (pre[b + 1] - pre[a]) / (b - a + 1);
    };
    let e = 0;
    let k = 0;
    for (let s0 = 0; s0 + sw <= (across ? W : H); s0 += sw) {
      for (let i = 0; i < len; i++) {
        let t = 0;
        for (let j = s0; j < s0 + sw; j++) t += across ? L[(w.y0 + i) * S + w.x0 + j] : L[(w.y0 + j) * S + w.x0 + i];
        prof[i] = t / sw;
        pre[i + 1] = pre[i] + prof[i];
      }
      let s2 = 0;
      for (let i = 0; i < len; i++) s2 += (avg(i, lp) - avg(i, hp)) ** 2;
      e += s2 / len;
      k++;
    }
    return k ? e / k : 0;
  };
  // Across + along: the lines dominate on v1.3+ patches (lines along X); older layouts printed them at
  // other angles, and the bed texture seen through a thin film is isotropic.
  return (100 * Math.sqrt(energy(true) + energy(false))) / level;
}

/** Texture band: finer than this is pixel noise (mm, moving-average radius). */
const TEXTURE_FINE_MM = 0.08;
/** Texture band: coarser than this is lighting/thickness drift (mm, moving-average radius). */
const TEXTURE_COARSE_MM = 0.6;
/**
 * Seam edges may spread over at most this much (mm, steepest-slope width, beyond the pixel sampling) across the lines (and along them when measurable) on either
 * axis of the sheet for the lines to be read. Real backlit photos so far: 0–0.32 mm; synthetic clean 0.13;
 * blur σ 0.8 / 1.1 / 1.6 px at 5.5 px/mm: 0.40 / 0.51 / 0.67 (σ 0.8 still reads right, σ ≥ 1.1 flips signs).
 */
export const LADDER_MAX_SEAM_BLUR_MM = 0.45;
/** Fewer seam profiles than this on an axis: its sharpness is unknown. */
const SEAM_BLUR_MIN_PROFILES = 24;
/** A zone is judged on its own seams when it has at least this many profiles on the axis (else the sheet's value). */
const SEAM_BLUR_MIN_ZONE_PROFILES = 8;

/**
 * Blur of the rectified photo along each axis of the sheet, from the edges at the patch seams (ribs, strips or
 * gaps — printed the same way along X and Y): profiles across every seam (±2.5 mm, each averaged over 1 mm along
 * it), each one's width = its 5–95 % brightness range / its steepest slope over one pixel, median per axis (and per
 * zone), with the pixel's own width (1.5 px) removed in quadrature; ± max(2.5, rib/2 + 2) mm, centred on the registered
 * seams (`shift`), every 1 mm along each seam from rib/2 + 1 mm past the crossing ribs. `y` = across the extrusion lines (profiles across the
 * seams that run along X) — blur there wipes out the gaps of too-high patches and reads them as right.
 * Why not the sheet's outline (v1.5.4 round 5): its front side is often out of the frame, and its back side shows
 * a bright rim on real prints (1.0–1.45 mm wide where the seams read 0.34–0.41), so one median over the four
 * sides was decided by the left/right sides — blur ALONG the lines — and let blur across them through (council
 * round 6: an object in front of the sheet or a cropped back edge, σY 1.6 px → +0.01 at confidence 0.9, truth −0.045).
 */
export function seamBlurMm(rect: RgbaImage, layout: LadderLayout, shift: ShiftField | null = null): { x: number | null; y: number | null; zones: { x: number | null; y: number | null }[] } {
  const S = rect.width;
  const L = luma(rect);
  const sh = layout.sheet;
  const pxX = (S - 1) / (sh.x1 - sh.x0);
  const pxY = (S - 1) / (sh.y1 - sh.y0);
  const at = (x: number, y: number) => {
    const u = (x - sh.x0) * pxX;
    const w = (sh.y1 - y) * pxY;
    const u0 = Math.floor(u);
    const w0 = Math.floor(w);
    if (u0 < 0 || w0 < 0 || u0 + 1 >= S || w0 + 1 >= rect.height) return NaN;
    const fu = u - u0;
    const fw = w - w0;
    return L[w0 * S + u0] * (1 - fu) * (1 - fw) + L[w0 * S + u0 + 1] * fu * (1 - fw) + L[(w0 + 1) * S + u0] * (1 - fu) * fw + L[(w0 + 1) * S + u0 + 1] * fu * fw;
  };
  const b = layout.block;
  const uniq = (v: string[]) => [...new Set(v)].map((k) => k.split(",").map(Number));
  const xs = [...new Set(layout.patches.map((p) => p.cell.x0))].filter((v) => v > b.x0 + 1e-6);
  const ys = [...new Set(layout.patches.map((p) => p.cell.y0))].filter((v) => v > b.y0 + 1e-6);
  const cols = uniq(layout.patches.map((p) => `${p.cell.x0},${p.cell.x1}`));
  const rows = uniq(layout.patches.map((p) => `${p.cell.y0},${p.cell.y1}`));
  // Both edges of the widest rib inside the window (a 5.4 mm rib filled ±2.5 mm and showed no edge at all).
  const R = Math.max(2.5, layout.params.rib / 2 + 2);
  // Clear of the crossing rib (and its node) by 1 mm, every 1 mm along the seam (small ladders: 12.5 mm patches
  // with 5.4 mm ribs left no room at rib + 1 per side, frameless 6 mm patches only 30 profiles at 2 mm steps).
  const inset = layout.params.rib / 2 + 1;
  const widths = { x: [] as number[], y: [] as number[] };
  const perZone = layout.zones.map(() => ({ x: [] as number[], y: [] as number[] }));
  const zoneOf = (x: number, y: number) => layout.zones.findIndex((z) => x >= z.rect.x0 - 1e-6 && x <= z.rect.x1 + 1e-6 && y >= z.rect.y0 - 1e-6 && y <= z.rect.y1 + 1e-6);
  // One profile across the seam at `pos` (vertical seam: x = pos, along X), at `a` along the seam.
  const profile = (pos0: number, a0: number, vertical: boolean) => {
    // Centred on the seam where the lattice registration found it (council round 7: corners 16 px off moved the
    // ±2.6 mm windows off the seams, a σY 1.6 photo measured 0.37 and read +0.01 at confidence 0.88).
    const d = shift ? shift(vertical ? pos0 : a0, vertical ? a0 : pos0) : { dx: 0, dy: 0 };
    const pos = pos0 + (vertical ? d.dx : d.dy);
    const a = a0 + (vertical ? d.dy : d.dx);
    const px = vertical ? pxX : pxY;
    const along = vertical ? pxY : pxX;
    const st = 0.25 / px;
    const v: number[] = [];
    for (let t = -R; t <= R + 1e-9; t += st) {
      let sum = 0;
      let n = 0;
      for (let e = -0.5; e <= 0.5 + 1e-9; e += 0.5 / along) {
        const q = vertical ? at(pos + t, a + e) : at(a + e, pos + t);
        if (!Number.isNaN(q)) {
          sum += q;
          n++;
        }
      }
      if (!n) return;
      v.push(sum / n);
    }
    const sorted = [...v].sort((p, q) => p - q);
    const range = sorted[Math.floor(sorted.length * 0.95)] - sorted[Math.floor(sorted.length * 0.05)];
    if (range < 12) return;
    let steepest = 0;
    for (let i = 0; i + 4 < v.length; i++) steepest = Math.max(steepest, Math.abs(v[i + 4] - v[i]));
    const w = range / steepest / px;
    const pix = 1.5 / px;
    const width = Math.sqrt(Math.max(0, w * w - pix * pix));
    (vertical ? widths.x : widths.y).push(width);
    const z = vertical ? zoneOf(pos0, a0) : zoneOf(a0, pos0);
    if (z >= 0) (vertical ? perZone[z].x : perZone[z].y).push(width);
  };
  for (const x of xs) for (const [y0, y1] of rows) for (let a = y0 + inset; a <= y1 - inset + 1e-9; a += 1) profile(x, a, true);
  for (const y of ys) for (const [x0, x1] of cols) for (let a = x0 + inset; a <= x1 - inset + 1e-9; a += 1) profile(y, a, false);
  const med = (v: number[], min: number) => (v.length >= min ? [...v].sort((p, q) => p - q)[v.length >> 1] : null);
  const x = med(widths.x, SEAM_BLUR_MIN_PROFILES);
  const y = med(widths.y, SEAM_BLUR_MIN_PROFILES);
  // Per zone (council round 7: defocus over the front third — σ 1.5 blended in over 160 rows — left the sheet's
  // median at 0.29 and read +0.01 at confidence 1 there): its own seams when it has enough, else the sheet's.
  const zones = perZone.map((z) => ({ x: med(z.x, SEAM_BLUR_MIN_ZONE_PROFILES) ?? x, y: med(z.y, SEAM_BLUR_MIN_ZONE_PROFILES) ?? y }));
  return { x, y, zones };
}

/** A zone needs at least this texture at its roughest read offset (blurred photos flatten every patch). */
export const LADDER_MIN_ROUGH_TEXTURE = 0.6;
/** The narrowest extrusion-line pitch the texture must keep (mm; 0.4 mm nozzle, ~0.42–0.45 mm lines). */
const LINE_PITCH_MM = 0.42;
/** Each across-lines profile is averaged over this much line (mm). */
const TEXTURE_STRIP_MM = 3;

// ---------------------------------------------------------------- zero crossing

/** Pool-adjacent-violators: weighted least-squares non-decreasing fit. */
export function isotonic(ys: number[], ws?: number[]): number[] {
  const blocks: { sum: number; w: number; n: number }[] = [];
  ys.forEach((y, i) => {
    const w = ws?.[i] ?? 1;
    blocks.push({ sum: y * w, w, n: 1 });
    while (blocks.length > 1) {
      const a = blocks[blocks.length - 2];
      const b = blocks[blocks.length - 1];
      if (a.sum / a.w <= b.sum / b.w) break;
      a.sum += b.sum;
      a.w += b.w;
      a.n += b.n;
      blocks.pop();
    }
  });
  return blocks.flatMap((b) => Array<number>(b.n).fill(b.sum / b.w));
}

/**
 * Sort by x, merge equal x (median score, weight = count). The median, not the
 * mean: one odd patch (a blob, a scratch, the fiducial's edge) must not move a
 * whole offset's level; on the real test #12 print a single ridged +0.06 patch
 * pulled its group below the deadband and made a zone "out of range".
 */
function grouped(xs: number[], ys: number[]) {
  const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const groups: { x: number; ys: number[] }[] = [];
  for (const i of idx) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(xs[i] - last.x) < 1e-9) last.ys.push(ys[i]);
    else groups.push({ x: xs[i], ys: [ys[i]] });
  }
  const median = (v: number[]) => {
    const s = [...v].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  return { xs: groups.map((g) => g.x), ys: groups.map((g) => median(g.ys)), ws: groups.map((g) => g.ys.length) };
}

/** Residual sum of squares of the isotonic fit of ys over xs. */
function isotonicSse(xs: number[], ys: number[]): number {
  const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b] || ys[a] - ys[b]);
  const sorted = idx.map((i) => ys[i]);
  const f = isotonic(sorted);
  return sorted.reduce((a, y, i) => a + (y - f[i]) ** 2, 0);
}

/** Where a piecewise-linear non-decreasing f(x) first reaches `level` (null if never). */
function firstReach(xs: number[], f: number[], level: number): number | null {
  if (f[0] >= level) return xs[0];
  for (let i = 1; i < xs.length; i++) {
    if (f[i] >= level) return xs[i - 1] + ((level - f[i - 1]) / (f[i] - f[i - 1])) * (xs[i] - xs[i - 1]);
  }
  return null;
}
/** Where it last is at or below `level`. */
function lastBelow(xs: number[], f: number[], level: number): number | null {
  const n = xs.length;
  if (f[n - 1] <= level) return xs[n - 1];
  for (let i = n - 2; i >= 0; i--) {
    if (f[i] <= level) return xs[i] + ((level - f[i]) / (f[i + 1] - f[i])) * (xs[i + 1] - xs[i]);
  }
  return null;
}

export interface Crossing {
  delta: number;
  status: ZoneStatus;
  /** Both sides of the "looks right" band were seen (too close below it, too high above it). */
  twoSided: boolean;
  direction?: "raise" | "lower";
  edge?: "raise" | "lower";
  confidence: number;
  residual: number;
}

/**
 * Zero crossing of scores over (effective) offsets. Scores rise with the
 * offset: < 0 too close, > 0 too high. Returns the offset where the fitted
 * monotone curve passes through zero (centre of the "looks right" band).
 * `step` is the ladder's offset spacing.
 */
export function zoneCrossing(xsIn: number[], scoresIn: number[], step?: number, deadband = LADDER_DEADBAND): Crossing {
  const { xs, ys, ws } = grouped(xsIn, scoresIn);
  const f = isotonic(ys, ws);
  const lo = xs[0];
  const hi = xs[xs.length - 1];
  const st = step ?? (hi - lo) / Math.max(1, xs.length - 1);
  const n = scoresIn.length;
  const mean = scoresIn.reduce((a, b) => a + b, 0) / n;
  const sst = scoresIn.reduce((a, s) => a + (s - mean) ** 2, 0);
  const sse = isotonicSse(xsIn, scoresIn);
  const residual = round3(Math.sqrt(sse / n));
  // How monotone the per-offset levels (medians) are. Single patches are
  // noisy (texture, dust, the odd blob), so their own scatter around the curve
  // is reported as `residual` but does not decide the confidence.
  const wsum = ws.reduce((a, b) => a + b, 0);
  const gmean = ys.reduce((a, y, i) => a + y * ws[i], 0) / wsum;
  const gsst = ys.reduce((a, y, i) => a + ws[i] * (y - gmean) ** 2, 0);
  const gsse = ys.reduce((a, y, i) => a + ws[i] * (y - f[i]) ** 2, 0);
  const monotone = gsst > 1e-9 && sst > 1e-9 ? Math.max(0, 1 - gsse / gsst) : 0;
  const first = f[0];
  const last = f[f.length - 1];
  // The levels must also stand out from the patch-to-patch scatter within each
  // offset: pure noise gives monotone-looking medians surprisingly often.
  // Pooled within-offset SD (around each offset's median) -> standard error of
  // a level; the fitted rise must be a few of those.
  let wss = 0;
  xsIn.forEach((x, i) => {
    const g = xs.findIndex((v) => Math.abs(v - x) < 1e-9);
    wss += (scoresIn[i] - ys[g]) ** 2;
  });
  const perGroup = n / xs.length;
  const pooled = n > xs.length ? Math.sqrt(wss / (n - xs.length)) : 0;
  const standOut = pooled > 1e-9 ? Math.min(1, (last - first) / ((LEVEL_SEPARATION * pooled) / Math.sqrt(perGroup))) : 1;
  const contrast = Math.min(1, (last - first) / (4 * deadband)) * standOut;
  if (first > deadband) {
    return { delta: lo, status: "out_of_range", twoSided: false, direction: "lower", confidence: round2(Math.min(1, first / (3 * deadband)) * 0.8), residual };
  }
  if (last < -deadband) {
    return { delta: hi, status: "out_of_range", twoSided: false, direction: "raise", confidence: round2(Math.min(1, -last / (3 * deadband)) * 0.8), residual };
  }
  const a = lastBelow(xs, f, -deadband) ?? lo; // still too close up to here
  const b = firstReach(xs, f, deadband) ?? hi; // too high from here
  const delta = (a + b) / 2;
  // Narrow, well-bracketed "looks right" band = confident.
  const bracketed = (first < -deadband ? 0.5 : 0) + (last > deadband ? 0.5 : 0);
  const width = Math.max(0, b - a) / Math.max(st, 1e-9);
  const sharp = 1 / (1 + Math.max(0, width - 1) * 0.5);
  const confidence = round2(Math.max(0.05, Math.min(1, (0.3 + 0.7 * bracketed) * monotone * contrast * sharp)));
  // Only one side of the "looks right" band was seen and it sits at the end of
  // the ladder: the true value may lie beyond it.
  const edge: "raise" | "lower" | undefined =
    last <= deadband && delta >= hi - st / 2 ? "raise" : first >= -deadband && delta <= lo + st / 2 ? "lower" : undefined;
  return { delta, status: confidence < LADDER_MIN_CONFIDENCE ? "uncertain" : "ok", twoSided: bracketed === 1, confidence, residual, edge };
}

/** The fitted rise across a zone's offsets must be this many standard errors of a level (pooled within-offset scatter). */
const LEVEL_SEPARATION = 4;

/** A zone below this confidence is reported uncertain (no correction). */
export const LADDER_MIN_CONFIDENCE = 0.25;

/** Patches with |score| above this are saturated (clearly too close/high) and only used for the crossing, not the gradient. */
export const ACTIVE_SCORE = 1.5;

export interface ZoneSample {
  offset: number;
  /** mm from the zone centre (x right, y back). */
  dx: number;
  dy: number;
  score: number;
}

export interface ZoneFit extends Crossing {
  gx: number;
  gy: number;
  gradientFitted: boolean;
}

/** Solve a small symmetric linear system (Gaussian elimination); null if singular. */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let acc = M[r][n];
    for (let k = r + 1; k < n; k++) acc -= M[r][k] * x[k];
    x[r] = acc / M[r][r];
  }
  return x;
}

/**
 * Fit e(x, y) = e0 + gx·dx + gy·dy for one zone (see the file comment).
 *
 * Near the crossing the score is roughly linear in the patch's height error:
 * s ≈ α·(offset − e(x, y)). Patches with |s| <= ACTIVE_SCORE (not saturated)
 * each give a local estimate offset − s/α of e at their position; a
 * least-squares plane through those (lightly regularised toward a flat zone)
 * gives the gradient, α is re-estimated from the residual slope, and this is
 * iterated. e0 is then the zero crossing of the monotone fit of all 25 scores
 * against (offset − gradient part), which is robust to the shape of the curve.
 * Too few unsaturated patches or no spread in position -> flat zone.
 */
export function fitZone(samples: ZoneSample[], step: number, maxGradient: number, deadband = LADDER_DEADBAND): ZoneFit {
  const s = samples.map((p) => p.score);
  const flat = zoneCrossing(samples.map((p) => p.offset), s, step, deadband);
  let gx = 0;
  let gy = 0;
  let gradientFitted = false;
  // Only a zone where both sides of the "looks right" band are seen can show
  // a tilt: with one side only, the in-zone variation of the score is texture
  // noise as often as height, and the plane would extrapolate past the ladder
  // (test #12: one-sided front zones fitted ±0.09 mm across a zone, +0.14 mm
  // at the bed edge, where the owner saw +0.03..+0.04).
  if (flat.status !== "out_of_range" && flat.twoSided && maxGradient > 0) {
    let e0 = flat.delta;
    // Initial slope: least squares through the origin on the unsaturated patches.
    const slope = (ex: number, egx: number, egy: number) => {
      let num = 0;
      let den = 0;
      samples.forEach((p, i) => {
        if (Math.abs(s[i]) > ACTIVE_SCORE) return;
        const t = p.offset - ex - egx * p.dx - egy * p.dy;
        num += t * s[i];
        den += t * t;
      });
      return den > 1e-12 ? num / den : 0;
    };
    let alpha = slope(e0, 0, 0);
    const span = Math.max(...samples.map((p) => Math.hypot(p.dx, p.dy))) || 1;
    for (let it = 0; it < 8 && alpha > 1e-6; it++) {
      const A = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      const b = [0, 0, 0];
      let n = 0;
      samples.forEach((p, i) => {
        if (Math.abs(s[i]) > ACTIVE_SCORE) return;
        const y = p.offset - s[i] / alpha;
        const row = [1, p.dx, p.dy];
        for (let r = 0; r < 3; r++) {
          b[r] += row[r] * y;
          for (let c = 0; c < 3; c++) A[r][c] += row[r] * row[c];
        }
        n++;
      });
      if (n < 6) break;
      // Mild ridge penalty on the height change across the zone (g·span, in mm).
      const lam = 0.05 * n * span * span;
      A[1][1] += lam;
      A[2][2] += lam;
      const x = solve(A, b);
      if (!x) break;
      e0 = x[0];
      gx = Math.max(-maxGradient, Math.min(maxGradient, x[1]));
      gy = Math.max(-maxGradient, Math.min(maxGradient, x[2]));
      const a2 = slope(e0, gx, gy);
      if (!(a2 > 1e-6)) break;
      alpha = a2;
      gradientFitted = true;
    }
    if (!gradientFitted) {
      gx = 0;
      gy = 0;
    }
  }
  if (!gradientFitted) return { ...flat, gx: 0, gy: 0, gradientFitted: false };
  const c = zoneCrossing(
    samples.map((p) => p.offset - gx * p.dx - gy * p.dy),
    s,
    step,
    deadband,
  );
  // The tilt must not explain the zone's levels away: it is only accepted
  // with a two-sided crossing, and its confidence is at least that of the
  // flat fit (the tilted offsets are all distinct, so the
  // per-offset medians no longer smooth the patch noise).
  // Nor when either fit alone is too weak to read: the flat fit carries the
  // check against within-offset scatter, the tilted one must stand on its own.
  if (c.status === "out_of_range" || !c.twoSided || flat.status === "uncertain" || c.confidence < LADDER_MIN_CONFIDENCE)
    return { ...flat, gx: 0, gy: 0, gradientFitted: false };
  const confidence = Math.max(c.confidence, flat.confidence);
  // Keep the plane within one ladder step of the tested range over the zone:
  // beyond that it is extrapolation, not measurement.
  const offs = samples.map((p) => p.offset);
  const lo = Math.min(...offs) - step;
  const hi = Math.max(...offs) + step;
  const n = Math.round(Math.sqrt(samples.length)) || 1;
  const grow = n > 1 ? n / (n - 1) : 1; // patch centres -> zone edges
  const hx = Math.max(...samples.map((p) => Math.abs(p.dx))) * grow;
  const hy = Math.max(...samples.map((p) => Math.abs(p.dy))) * grow;
  const reach = Math.abs(gx) * hx + Math.abs(gy) * hy;
  const room = Math.max(0, Math.min(hi - c.delta, c.delta - lo));
  const k = reach > room ? room / reach : 1;
  return { ...c, confidence, status: confidence < LADDER_MIN_CONFIDENCE ? "uncertain" : "ok", gx: gx * k, gy: gy * k, gradientFitted };
}

// ---------------------------------------------------------------- mesh

// ---------------------------------------------------------------- texture reading (v1.5.4)

/** A zone's texture must rise by this factor across the ladder for full confidence. */
export const LADDER_FULL_RISE = 2;
/**
 * Below this confidence (a rise of LADDER_FULL_RISE^0.5 ≈ 1.41×) a texture zone is uncertain: when every
 * patch is about equally rough (the nozzle far off: unmerged lines or a ploughed film everywhere), the
 * smoothest one is noise and must not give a direction.
 */
export const LADDER_TEXTURE_MIN_CONFIDENCE = 0.5;
/** Offsets whose fitted texture lies within this factor of the smoothest are read as equally smooth. */
const LADDER_MIN_RISE = 1.15;
/** ... and within this many standard errors of a level (pooled within-offset scatter of the log texture). */
const RISE_SEPARATION = 2;
/** The rise across the read offsets must be this many standard errors of a per-offset median (council). */
export const TEXTURE_SEPARATION = 3;
/** Least degrees of freedom (read patches − read offsets) for the scatter estimate. */
const TEXTURE_MIN_DOF = 3;
/**
 * Least source-photo resolution on the sheet, px/mm (the shortest outline side). Synthetic photos with
 * area-sampled pixels read right down to 3.4 px/mm and invert at 2.2 (one pixel per 0.45 mm line pitch).
 */
export const LADDER_MIN_PX_PER_MM = 4;
/**
 * The smoothest patches must be solid plastic: a see-through film (the nozzle far too close, little came
 * out) or a patch of thin unmerged lines (far too high) can look smooth too, and reading it as right
 * would send the nozzle further the wrong way. Window level: 0 = plastic, 1 = screen.
 */
export const LADDER_MAX_SMOOTH_LEVEL = 0.25;
/**
 * The same without a bright screen in view (window level unknown): the answer's patches may be at most
 * this much brighter than the photo's plastic level (window median / 25th percentile of the window
 * medians). Real backlit photos: every answer offset ≤ 1.09 (v1.4 no-ribs print, front zones). A backstop
 * only: the real leaky −0.06 films of the v1.5.3 print measure 1.01–1.13, mostly under it; what keeps them
 * from being read as right is that they are ROUGH (ridges), not that they are bright.
 */
export const LADDER_MAX_SMOOTH_BRIGHT = 1.1;
/** The answer's patches may be at most this much brighter (× the plastic level) than any higher offset's patches. */
export const LADDER_FILM_EXCESS = 0.06;
/** …or more than this, when it stands out from the patches' brightness scatter by LADDER_FILM_T standard errors. */
export const LADDER_FILM_MIN_EXCESS = 0.035;
export const LADDER_FILM_T = 5;
/** Smoothest median texture below which a zone brighter than a higher offset by > LADDER_FILM_SMOOTH_EXCESS is a film. */
export const LADDER_FILM_TEXTURE = 0.3;
export const LADDER_FILM_SMOOTH_EXCESS = 0.01;

export interface TextureSample {
  offset: number;
  /** null: the patch is missing (bare screen). */
  texture: number | null;
  level?: number;
  /** Window median / the photo's plastic level. */
  bright?: number;
  /** Patch centre (bed mm): lets the brightness checks remove the lighting's slope across the zone. */
  x?: number;
  y?: number;
}

export interface TextureZoneFit extends ZoneFit {
  /** Offset of the smoothest read level (null: too few offsets read). */
  smoothest: number | null;
  /** Every offset is as smooth as the best one: no defect seen anywhere. */
  flat: boolean;
  /** Log-texture of the fitted minimum (the zone's "right" level). */
  floor: number;
  /** out_of_range: the true value lies at least this far (end offset ∓ step/2). */
  beyond?: number;
  refusal?: string;
}

/** Unimodal (non-increasing then non-decreasing) least-squares fit. */
function unimodal(v: number[]): number[] {
  let bestSse = Infinity;
  let best: number[] = [];
  for (let m = 0; m < v.length; m++) {
    const left = isotonic(v.slice(0, m + 1).map((x) => -x)).map((x) => -x);
    const right = isotonic(v.slice(m));
    const f = [...left.slice(0, m), Math.min(left[m], right[0]), ...right.slice(1)];
    const sse = f.reduce((a, x, i) => a + (x - v[i]) ** 2, 0);
    if (sse < bestSse - 1e-12) {
      bestSse = sse;
      best = f;
    }
  }
  return best;
}

/**
 * One zone from its patches' extrusion-line texture: the offset whose patches are the smoothest is the
 * right one there (mesh delta = that offset). Per-offset medians of log texture, unimodal fit, parabola
 * refinement; a minimum at the ladder's end is out of range only when the last step down is significant,
 * otherwise it is in range with `edge` set. An offset whose patches are all missing counts as rougher
 * than anything read (not right, either way: too high ones did not stick, too close ones are see-through
 * or torn); a missing patch with a sibling read at its offset is left out.
 * No in-zone gradient (gx = gy = 0): neighbouring zones are blended by zonesToMesh.
 */
export function textureZone(samples: TextureSample[], offsets: number[], step: number): TextureZoneFit {
  const none: TextureZoneFit = { delta: 0, status: "uncertain", twoSided: false, confidence: 0, residual: 0, gx: 0, gy: 0, gradientFitted: false, smoothest: null, flat: false, floor: 0 };
  const byO = new Map<number, number[]>();
  const levels = new Map<number, number[]>();
  const brights = new Map<number, number[]>();
  const located: { o: number; x: number; y: number; v: number }[] = [];
  for (const s of samples) {
    // A texture of 0 is a reading (a patch so smooth, or a photo so compressed, that no line shows): dropping
    // it left only the rougher patches of the smoothest offset (council round 3: JPEG quality 40 reversed
    // the sign); kept at the log floor.
    if (s.texture === null || !(s.texture >= 0)) continue;
    byO.set(s.offset, [...(byO.get(s.offset) ?? []), Math.log(Math.max(1e-3, s.texture))]);
    levels.set(s.offset, [...(levels.get(s.offset) ?? []), s.level ?? 0]);
    brights.set(s.offset, [...(brights.get(s.offset) ?? []), s.bright ?? 1]);
    if (s.x !== undefined && s.y !== undefined && s.bright !== undefined && s.bright > 0) located.push({ o: s.offset, x: s.x, y: s.y, v: Math.log(s.bright) });
  }
  const med = (v: number[]) => {
    const t = [...v].sort((a, b) => a - b);
    return t.length % 2 ? t[t.length >> 1] : (t[t.length / 2 - 1] + t[t.length / 2]) / 2;
  };
  const read = [...byO.keys()].sort((a, b) => a - b).map((o) => ({ o, v: med(byO.get(o)!) }));
  const missingAt = new Set(samples.filter((s) => s.texture === null).map((s) => s.offset));
  const lost = offsets.filter((o) => missingAt.has(o) && !byO.has(o));
  if (read.length < 2 || read.length + lost.length < 3) return none;
  let wss = 0;
  let nn = 0;
  for (const p of read) for (const v of byO.get(p.o)!) {
    wss += (v - p.v) ** 2;
    nn++;
  }
  const pooled = nn > read.length ? Math.sqrt(wss / (nn - read.length)) : 0;
  const thr = Math.max(Math.log(LADDER_MIN_RISE), (RISE_SEPARATION * pooled) / Math.sqrt(nn / read.length));
  const f0 = unimodal(read.map((p) => p.v));
  const smoothest = read[f0.indexOf(Math.min(...f0))].o;
  const maxV = Math.max(...read.map((p) => p.v));
  // An offset whose patches are all gone is not the right one, whichever way it is off (too high: did not
  // stick; too close: a see-through film, or welded and torn): rougher than anything read.
  const extra = lost.map((o) => ({ o, v: maxV + Math.log(1.5) }));
  const pts = [...read, ...extra].sort((a, b) => a.o - b.o);
  const n = pts.length;
  const f = unimodal(pts.map((p) => p.v));
  const lo = Math.min(...f);
  const inMin = f.map((v, i) => (v <= lo + thr ? i : -1)).filter((i) => i >= 0);
  const r0 = inMin[0];
  const r1 = inMin[inMin.length - 1];
  let rss = 0;
  pts.forEach((p, i) => {
    for (const v of byO.get(p.o) ?? []) rss += (v - f[i]) ** 2;
  });
  const residual = round3(Math.sqrt(rss / Math.max(1, nn)));
  if (r0 === 0 && r1 === n - 1) return { ...none, smoothest, flat: true, floor: lo, residual };
  // Where the roughness is least. Bracketed (the band of equally smooth offsets ends inside the ladder
  // on both sides): a V (roughness grows about linearly with |offset − truth| on both sides) fitted by
  // least squares to the per-offset texture over the whole ladder, its vertex kept within half a step
  // of the band. A band that reaches the ladder's end: its middle (only one arm of the V is seen, and
  // extrapolating it over-corrects; under-correcting is the safe side).
  const counts = pts.map((p) => Math.max(1, byO.get(p.o)?.length ?? 1));
  const T = pts.map((p) => Math.exp(p.v));
  // The end offset alone smoother than everything else: the V's vertex is searched within half a step
  // inside that end; only a vertex at the end itself (within step/8) is out of range.
  const endLow = r0 === 0 && r1 === 0;
  const endHigh = r0 === n - 1 && r1 === n - 1;
  const vFit = (r0 > 0 && r1 < n - 1) || endLow || endHigh;
  // Spacing next to each end and each band edge (offsets need not be evenly spaced; `step` is the mean).
  const gap = (i: number) => pts[i + 1].o - pts[i].o;
  const stepLo = gap(0);
  const stepHi = gap(n - 2);
  const lo0 = endHigh ? pts[n - 1].o - stepHi / 2 : Math.max(pts[0].o, pts[r0].o - (r0 > 0 ? gap(r0 - 1) / 2 : 0));
  const hi0 = endLow ? pts[0].o + stepLo / 2 : Math.min(pts[n - 1].o, pts[r1].o + (r1 < n - 1 ? gap(r1) / 2 : 0));
  let delta = endLow ? pts[0].o : endHigh ? pts[n - 1].o : (pts[r0].o + pts[r1].o) / 2;
  let bestSse = Infinity;
  for (let k = 0; vFit && k <= 80; k++) {
    const d = lo0 + ((hi0 - lo0) * k) / 80;
    let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    pts.forEach((p, i) => {
      const x = Math.abs(p.o - d);
      sw += counts[i];
      sx += counts[i] * x;
      sy += counts[i] * T[i];
      sxx += counts[i] * x * x;
      sxy += counts[i] * x * T[i];
    });
    const den = sw * sxx - sx * sx;
    if (den <= 1e-12) continue;
    const slope = (sw * sxy - sx * sy) / den;
    if (!(slope > 0)) continue;
    const icpt = (sy - slope * sx) / sw;
    const sse = pts.reduce((acc, p, i) => acc + counts[i] * (T[i] - icpt - slope * Math.abs(p.o - d)) ** 2, 0);
    if (sse < bestSse - 1e-12) {
      bestSse = sse;
      delta = d;
    }
  }
  // Never past the smoothest read offset toward the side whose texture rises more slowly per mm: the V is
  // symmetric, so a shallow arm (too-high patches can roughen much less than too-close ones: real v1.5.1
  // zone 2,0 rises ~2.5–5× faster on the too-close side) pulls its vertex that way (council round 2: truth
  // −0.01 read +0.014 in 93% of zones at slopes 15/5 per mm). The band middle at a ladder end is the same.
  {
    // (Clamping to the far edge of the equally smooth read offsets instead let 29–60% of truth −0.02/−0.03
    // zones read a raise at slopes 15/3; the single smoothest median keeps that at 1–11%.)
    const rawMin = read.reduce((a, p) => (p.v < a.v ? p : a));
    const slopeL = r0 > 0 ? (f[0] - lo) / (pts[r0].o - pts[0].o) : 0;
    const slopeR = r1 < n - 1 ? (f[n - 1] - lo) / (pts[n - 1].o - pts[r1].o) : 0;
    // A quarter step of slack: snapping exactly onto a discrete offset moved well-read synthetic zones and
    // near-ties by up to half a step; the wrong-sign rates above are the same with it.
    // The quarter is of the spacing on the side it moves to (council round 4: an uneven ladder −0.10…−0.06,
    // +0.06…+0.10 used the mean step 0.04 across the 0.12 gap). Without a neighbour on that side, the mean.
    const ri = pts.findIndex((p) => p.o === rawMin.o);
    const slackR = (ri < n - 1 ? pts[ri + 1].o - pts[ri].o : step) / 4;
    const slackL = (ri > 0 ? pts[ri].o - pts[ri - 1].o : step) / 4;
    if (delta > rawMin.o + slackR && slopeR < slopeL) delta = rawMin.o + slackR;
    else if (delta < rawMin.o - slackL && slopeL < slopeR) delta = rawMin.o - slackL;
    // Never across 0 from the smoothest read offset: the refinement interpolates between offsets, and over a
    // wide gap it reversed a clearly measured answer (council round 5: offsets −0.10, −0.04, −0.02, +0.10,
    // −0.02 smoothest in 9/9 zones, truth −0.03, read +0.01 at confidence 1). 0 is the safe side.
    if (rawMin.o < 0 && delta > 0) delta = 0;
    else if (rawMin.o > 0 && delta < 0) delta = 0;
    // Smoothest at 0 itself: no side is measured (council round 11: offsets −0.08, −0.05, 0, +0.05 with a weak
    // too-high response, truth −0.03, read +0.005…+0.01 on every point).
    else if (Math.abs(rawMin.o) < 1e-9) delta = 0;
    // The same for the fitted minimum (`smoothest`), which can differ from the raw one (council round 12: a six-offset
    // ladder reported smoothest 0 and read +0.053 at confidence 1): either at 0, or the two on opposite sides → 0.
    if (Math.abs(smoothest) < 1e-9 || (smoothest < 0 && delta > 0) || (smoothest > 0 && delta < 0)) delta = 0;
  }
  const full = Math.log(LADDER_FULL_RISE);
  const riseL = f[0] - lo;
  const riseR = f[n - 1] - lo;
  let status: ZoneStatus = "ok";
  let direction: "raise" | "lower" | undefined;
  let edge: "raise" | "lower" | undefined;
  let beyond: number | undefined;
  let confidence: number;
  if (r0 === 0) {
    confidence = Math.min(1, riseR / full);
    if (r1 === 0 && delta <= pts[0].o + stepLo / 8) {
      status = "out_of_range";
      direction = "lower";
      // The truth lies below the end; correct by the end only toward the side it says (an all-positive
      // ladder read "lower" must not raise the nozzle), and claim no more than end + half the end spacing.
      beyond = pts[0].o + stepLo / 2;
      delta = Math.min(0, pts[0].o);
    } else {
      edge = "lower";
      // The band reaches the low end: the truth is at or below it. On a ladder that lies above 0 there
      // (one-sided), its middle would raise a nozzle that may need lowering: no correction instead.
      delta = Math.min(0, delta);
    }
  } else if (r1 === n - 1) {
    confidence = Math.min(1, riseL / full);
    if (r0 === n - 1 && delta >= pts[n - 1].o - stepHi / 8) {
      status = "out_of_range";
      direction = "raise";
      beyond = pts[n - 1].o - stepHi / 2;
      delta = Math.max(0, pts[n - 1].o);
    } else {
      edge = "raise";
      // Council round 2: offsets [−0.10, −0.03, −0.025], truth +0.03 read −0.027 at confidence 1.
      delta = Math.max(0, delta);
    }
  } else {
    // Both sides rise by more than the noise band (the band ends inside the ladder); the larger rise says
    // how clearly the ladder brackets the answer.
    confidence = Math.min(1, Math.max(riseL, riseR) / full);
  }
  // Evidence from measured patches alone: missing offsets only add to it. Without them, the read offsets
  // must still rise away from the answer (a blank or flat zone with one offset gone is not a reading), and
  // the smoothest read offset must lie at the answer (within a step).
  {
    const fr = unimodal(read.map((p) => p.v));
    const rise = Math.max(...fr) - Math.min(...fr);
    const measured = Math.min(1, rise / full);
    // ... and stand out from the scatter of patches at one offset: medians of pure noise often look like a
    // valley (council: 45% of zones of random texture at σ 0.5 were read, half at confidence 1). A rank
    // test (roughest offset vs the answer's patches) was tried: with 4 patches per offset, the smoothest and
    // roughest of four noise groups separate completely too often.
    // σ from the scatter around each offset's MEAN (residuals around a median understate it), standard
    // error of a median = 1.2533 σ / √n.
    let ss = 0;
    for (const p of read) {
      const v = byO.get(p.o)!;
      const mean = v.reduce((x, y) => x + y, 0) / v.length;
      for (const x of v) ss += (x - mean) ** 2;
    }
    // Too few patches to see the scatter (e.g. one per offset in a torn zone): no reading (σ would be 0 and
    // any noise a "rise").
    if (nn - read.length < TEXTURE_MIN_DOF) confidence = 0;
    const sigma = nn > read.length ? Math.sqrt(ss / (nn - read.length)) : 0;
    const se = (1.2533 * sigma) / Math.sqrt(nn / read.length);
    const at = status === "out_of_range" ? (direction === "lower" ? pts[0].o : pts[n - 1].o) : delta;
    const frLo = Math.min(...fr);
    // A rise under TEXTURE_SEPARATION standard errors is not a reading; full confidence needs twice that.
    // (4 SE also refused real in-zone tilts: a 0.024 mm slope across a synthetic zone scatters the patches
    // of one offset as much as noise does. At 3 SE, 8% of pure-noise zones are read, either direction.)
    const sep = se > 0 ? rise / se : Infinity;
    confidence = sep >= TEXTURE_SEPARATION ? Math.min(confidence, measured, sep / (2 * TEXTURE_SEPARATION)) : 0;
    const near = Math.min(...read.filter((_, i) => fr[i] <= frLo + thr).map((p) => Math.abs(p.o - at)));
    if (near > step + 1e-9) confidence = 0;
    // The read patches get smoother toward an end of what was read, and the offsets past it are all
    // missing: the valley's far arm is only imputed, so where the answer lies is not measured (council
    // round 2: the default ladder with both positive offsets gone in one zone read −0.025 at 0.88, truth +0.02).
    const smoothSet = read.map((_, i) => i).filter((i) => fr[i] <= frLo + thr);
    if ((smoothSet.includes(read.length - 1) && lost.some((o) => o > read[read.length - 1].o)) || (smoothSet.includes(0) && lost.some((o) => o < read[0].o)))
      confidence = 0;
  }
  confidence = round2(confidence);
  const fit: TextureZoneFit = { delta, status, direction, edge, beyond, twoSided: r0 > 0 && r1 < n - 1, confidence, residual, gx: 0, gy: 0, gradientFitted: false, smoothest, flat: false, floor: lo };
  const refuse = (refusal: string): TextureZoneFit => ({ ...fit, delta: 0, status: "uncertain", direction: undefined, edge: undefined, beyond: undefined, confidence: 0, refusal });
  // The truth lies between the smoothest offset's neighbours (texture grows with |offset − truth| on each side);
  // where in a gap wider than new ladders allow depends on how fast each side roughens, which is not known
  // (council round 5: offsets −0.10, −0.04, +0.08, +0.10 with a weak too-high response read truth −0.01 as
  // +0.085 at confidence 1).
  {
    const k = offsets.findIndex((o) => Math.abs(o - smoothest) < 1e-9);
    const wide = [k > 0 ? smoothest - offsets[k - 1] : 0, k >= 0 && k < offsets.length - 1 ? offsets[k + 1] - smoothest : 0].some((g) => g > LADDER_MAX_OFFSET_GAP + 1e-9);
    if (wide)
      return refuse(`the smoothest offset (${smoothest}) has a neighbour more than ${LADDER_MAX_OFFSET_GAP} mm away: the ladder cannot place the answer inside that gap (print a ladder with closer offsets)`);
  }
  // No lowering from a one-sided reading: smoothest at the ladder's LOW end with no rise below it is what a right
  // patch there looks like, and also what a see-through film does (the nozzle too close, little plastic, no lines;
  // only its brightness differs, and thinner right patches are brighter too). Lowering on a film moves the nozzle
  // further the wrong way (council round 10: films leaking 2–5 % on the two lowest offsets, truth +0.03, read
  // −0.03…−0.04 in every zone once ±3 noise lifted their texture over LADDER_FILM_TEXTURE; a film on the lowest
  // offset gave a global "lower ≥ 0.012" at truth +0.005). A lowering needs the too-close side seen as ROUGHER
  // (squish ridges, as on the real v1.5.3 photo B) below the answer. Too-high patches show gaps between lines, and
  // missing ones are counted, so a one-sided raise stays readable.
  if (r0 === 0 && pts[0].o < 0)
    return refuse(`the smoothest offsets reach the ladder's low end (${pts[0].o}) with nothing rougher below: either the nozzle is too high there, or those patches are see-through films (too close: smooth too). No lowering from that; run the coarse Z test (generate_coarse_test), or a ladder reaching lower`);
  // Too little line texture anywhere: blur (focus, motion, a soft lens) and compression flatten every patch
  // alike, and what is left of the differences is block noise, not lines (council round 4: σ 2 px blur +
  // JPEG 65, truth −0.05, read +0.01…+0.023 at confidence 0.70–0.83; roughest offset median < 0.45 there,
  // ≥ 0.82 in every readable zone of the real photos).
  const roughest = Math.exp(maxV);
  if (roughest < LADDER_MIN_ROUGH_TEXTURE)
    return refuse(`too little line texture (roughest offset ${round2(roughest)}, at least ${LADDER_MIN_ROUGH_TEXTURE} needed): the photo looks blurred or over-compressed`);
  // One valley: a read offset far off the unimodal fit (e.g. both ends smooth, the middle rough) is not a
  // texture-vs-offset curve; the fit would pick one end and ignore the other.
  for (let i = 0; i < n; i++) {
    if (!byO.has(pts[i].o)) continue;
    if (Math.abs(pts[i].v - f[i]) > thr + 1e-9)
      return refuse(`texture does not form one valley over the offsets (${pts.map((p) => `${p.o}: ${round2(Math.exp(p.v))}`).join(", ")})`);
  }
  // Every offset read as the answer must be solid plastic, not a see-through film (too close, little came
  // out) or sparse unmerged lines (too high): those can look smooth too. Window level when the screen is in
  // view; brightness against the photo's plastic level always.
  for (let i = r0; i <= r1; i++) {
    const lv = levels.get(pts[i].o);
    const bv = brights.get(pts[i].o);
    if (!lv || !bv) continue;
    // The right offset sticks: when most of its patches are missing, the ones read are a part of the zone that
    // printed differently from the rest (council round 8: a 3×3 block missing, the zone's back corner −0.12,
    // read +0.06 from the surviving front row and left column).
    const all = samples.filter((q) => Math.abs(q.offset - pts[i].o) < 1e-9).length;
    if (all && (all - bv.length) * 2 >= all)
      return refuse(`most patches at the smoothest offset (${pts[i].o}) are missing (${all - bv.length} of ${all}): the patches read are only part of the zone`);
    const l = med(lv);
    const b = med(bv);
    if (l > LADDER_MAX_SMOOTH_LEVEL || b > LADDER_MAX_SMOOTH_BRIGHT)
      return refuse(`the smoothest patches (${pts[i].o}) look see-through (level ${round2(l)}, at most ${LADDER_MAX_SMOOTH_LEVEL}; brightness ${round2(b)}× the plastic, at most ${LADDER_MAX_SMOOTH_BRIGHT}): a thin film or sparse lines look smooth too`);
    // A film is thinner than the patches printed above it: smooth but brighter than a HIGHER offset's patches
    // (thicker plastic) is a see-through film, whatever the photo's plastic level. Refused when the excess is
    // large (> LADDER_FILM_EXCESS) or clearly beyond the patches' own scatter (> LADDER_FILM_MIN_EXCESS at
    // > LADDER_FILM_T robust standard errors). Council round 6: leak 0.3 on −0.06, truth 0 → −0.045 at confidence 1
    // (excess 0.09); round 7: leak 0.18 on −0.06 and −0.02, truth +0.03 → every zone −0.03…−0.04 (excess 0.057).
    // Real photos (any smoothest-vs-higher pair, readable or not): excess up to 0.06 at t up to 23 (no-ribs),
    // 0.024 at t 11 (v1.5.1), 0.022 at t 7.8 (#12) — brightness alone cannot separate films from thin right patches.
    // Bare screen that the missing-patch test did not catch (a shadow edge, low exposure, glare: council round
    // 8) is smooth too, and far brighter than plastic at ANY other offset: smoothest patches brighter than a
    // LOWER offset's by more than LADDER_FILM_EXCESS in every same-row or every same-column pair are refused too
    // (a right patch is not that much brighter than a thinner one; real zones ≤ 0.03).
    // Pairs: every row and every column of a zone's Latin square holds each offset once, so comparing patches
    // in the same column cancels any lighting that changes across X (and rows, along Y) — a 4–6 % light step
    // inside a zone took the plain-median t from 27 to 2.3 (council round 8). A film is refused when every pair of
    // one direction (≥ 3 pairs) is > LADDER_FILM_MIN_EXCESS brighter.
    for (const o of byO.keys()) {
      if (Math.abs(o - pts[i].o) < 1e-9) continue;
      const ov = brights.get(o)!;
      const above = med(ov);
      const excess = b - above;
      const dev = [...bv.map((v) => Math.abs(v - b)), ...ov.map((v) => Math.abs(v - above))];
      const sd = Math.max(0.003, 1.4826 * med(dev));
      const t = excess / (sd * Math.sqrt(1 / bv.length + 1 / ov.length));
      const pairMin = pairedExcess(located, pts[i].o, o, "min");
      // Geometric-mean excess: a balanced Latin square averages lighting out (council round 9: a 10 % diagonal
      // ramp defeated every pair test for a 0.18 film).
      const gm = Math.exp(bv.reduce((a, v) => a + Math.log(v), 0) / bv.length - ov.reduce((a, v) => a + Math.log(v), 0) / ov.length) - 1;
      const smooth = Math.exp(pts[i].v);
      if (o > pts[i].o && (excess > LADDER_FILM_EXCESS || (excess > LADDER_FILM_MIN_EXCESS && t > LADDER_FILM_T) || pairMin > LADDER_FILM_MIN_EXCESS))
        return refuse(`the smoothest patches (${pts[i].o}) are ${round2(Math.max(excess, pairMin))} brighter than the thicker ones at ${o} (${round2(t)} standard errors): a thin see-through film looks smooth too`);
      // Glass-smooth AND brighter than thicker patches: a film (council round 9, Astra's discriminator: every
      // synthetic film 0.05–0.18 has texture 0.22–0.24 and excess 1.7–6 %; real readable zones' smoothest
      // texture ≥ 0.36, and those below 0.5 are ≤ 2.5 % brighter).
      // Against a LOWER offset too: bare screen a shadow pulled under the missing-patch cut is as smooth (0.10–0.25)
      // and brighter than the plastic beside it (council round 9, Opus: a 50 % diagonal shadow, +0.04 at confidence 1).
      if (smooth < LADDER_FILM_TEXTURE && gm > LADDER_FILM_SMOOTH_EXCESS)
        return refuse(`the smoothest patches (${pts[i].o}) are glass-smooth (texture ${round2(smooth)}, under ${LADDER_FILM_TEXTURE}) and ${round2(gm * 100)} % brighter than the ${o > pts[i].o ? "thicker" : "thinner"} ones at ${o}: ${o > pts[i].o ? "a thin see-through film" : "bare screen (a missing patch)"} looks like that`);
      const pairMed = pairedExcess(located, pts[i].o, o, "median");
      // Fewer than 3 pairs (most of the thinner patches missing): the geometric means (council round 10: a shadow
      // + ±5 noise left two −0.06 patches beside bare screen 28 % brighter, read +0.04 at confidence 1).
      const pairless = !(pairMed > -Infinity);
      if (o < pts[i].o && (pairMed > LADDER_FILM_EXCESS || (pairless && gm > LADDER_FILM_EXCESS)))
        return refuse(`the smoothest patches (${pts[i].o}) are ${round2(pairless ? gm : pairMed)} brighter than the thinner ones at ${o}${pairless ? "" : " in most patch pairs"}: bare screen (a missing patch) looks smooth too`);
    }
  }
  if (confidence < LADDER_TEXTURE_MIN_CONFIDENCE) return { ...fit, status: "uncertain", direction: undefined, edge: undefined, beyond: undefined };
  return fit;
}

/**
 * Brightness excess of offset `a` over offset `b` over same-column pairs and same-row pairs (≥ 3 pairs; the
 * larger of the two directions' minimum, or median), as a ratio − 1; −Infinity when there are too few pairs.
 */
function pairedExcess(pts: { o: number; x: number; y: number; v: number }[], a: number, b: number, stat: "min" | "median"): number {
  let best = -Infinity;
  for (const key of ["x", "y"] as const) {
    const groups = new Map<number, { a?: number; b?: number }>();
    for (const p of pts) {
      const k = Math.round(p[key] * 10);
      const g = groups.get(k) ?? {};
      if (Math.abs(p.o - a) < 1e-9) g.a = p.v;
      else if (Math.abs(p.o - b) < 1e-9) g.b = p.v;
      groups.set(k, g);
    }
    const d = [...groups.values()].filter((g) => g.a !== undefined && g.b !== undefined).map((g) => Math.exp(g.a! - g.b!) - 1);
    if (d.length < 3) continue;
    d.sort((p, q) => p - q);
    // "median": a shadow edge crossing the zone diagonally spoils one pair (council round 9: 0.30, 0.30, −0.03).
    best = Math.max(best, stat === "min" ? d[0] : d.length % 2 ? d[d.length >> 1] : (d[d.length / 2 - 1] + d[d.length / 2]) / 2);
  }
  return best;
}

function axisInterp(centers: number[], v: number): [number, number, number] {
  if (v <= centers[0]) return [0, 0, 0];
  const n = centers.length;
  if (v >= centers[n - 1]) return [n - 1, n - 1, 0];
  let i = 0;
  while (centers[i + 1] < v) i++;
  return [i, i + 1, (v - centers[i]) / (centers[i + 1] - centers[i])];
}

export interface ZonePlane {
  zx: number;
  zy: number;
  delta: number;
  gx: number;
  gy: number;
}

/**
 * A zone's plane at (x, y), with the point clamped into the printed area (no
 * extrapolation beyond the outermost zones). Between neighbouring zones the
 * plane extends across the gap, so a bed that is one plane is reproduced exactly.
 */
function planeAt(z: LadderZone, p: ZonePlane, x: number, y: number, area: Rect) {
  const cx = Math.min(area.x1, Math.max(area.x0, x)) - z.cx;
  const cy = Math.min(area.y1, Math.max(area.y0, y)) - z.cy;
  return p.delta + p.gx * cx + p.gy * cy;
}

/**
 * Mesh-point deltas from the zone planes: bilinear blend (over the zone
 * centres) of the neighbouring zones' planes, each evaluated at the point.
 * Continuous across zones; inside a zone near its centre it follows that
 * zone's plane; beyond the outer zone centres the outer planes take over.
 */
/**
 * Each mesh point's blended delta kept between 0 and its own zone's delta (the zone whose rectangle holds it, else the
 * nearest one): blending may soften a zone's correction toward its neighbours, never carry a neighbour's sign into it
 * (council round 11: an uncertain zone needing −0.05 got +0.01…+0.02 from neighbouring raises; photo #12, 22 points up
 * to +0.03 inside its uncertain back zones).
 */
export function ownZoneClamp(layout: LadderLayout, zones: { zx: number; zy: number; delta: number; status: ZoneStatus }[], mesh: BedMesh, raw: number[][]): number[][] {
  const rows = raw.length;
  const cols = raw[0]?.length ?? 0;
  const hasGeom = mesh.maxX > mesh.minX && mesh.maxY > mesh.minY;
  const x0 = hasGeom ? mesh.minX : layout.sheet.x0;
  const x1 = hasGeom ? mesh.maxX : layout.sheet.x1;
  const y0 = hasGeom ? mesh.minY : layout.sheet.y0;
  const y1 = hasGeom ? mesh.maxY : layout.sheet.y1;
  return raw.map((row, r) =>
    row.map((v, c) => {
      const x = x0 + (cols > 1 ? (c / (cols - 1)) * (x1 - x0) : 0);
      const y = y0 + (rows > 1 ? (r / (rows - 1)) * (y1 - y0) : 0);
      let best = layout.zones[0];
      let bd = Infinity;
      for (const z of layout.zones) {
        const dx = Math.max(z.rect.x0 - x, 0, x - z.rect.x1);
        const dy = Math.max(z.rect.y0 - y, 0, y - z.rect.y1);
        const d = dx * dx + dy * dy + 1e-9 * ((x - z.cx) ** 2 + (y - z.cy) ** 2);
        if (d < bd) {
          bd = d;
          best = z;
        }
      }
      const zr = zones.find((q) => q.zx === best.zx && q.zy === best.zy);
      const own = !zr || zr.status === "uncertain" ? 0 : zr.delta;
      return Math.max(Math.min(0, own), Math.min(Math.max(0, own), v));
    }),
  );
}

export function zonesToMesh(layout: LadderLayout, planes: ZonePlane[], mesh: BedMesh): number[][] {
  const { zonesX, zonesY } = layout.params;
  const zoneAt = (zx: number, zy: number) => layout.zones[zy * zonesX + zx];
  const planeOf = (zx: number, zy: number) => planes.find((p) => p.zx === zx && p.zy === zy)!;
  const cx = Array.from({ length: zonesX }, (_, i) => zoneAt(i, 0).cx);
  const cy = Array.from({ length: zonesY }, (_, j) => zoneAt(0, j).cy);
  const area: Rect = {
    x0: Math.min(...layout.zones.map((z) => z.rect.x0)),
    y0: Math.min(...layout.zones.map((z) => z.rect.y0)),
    x1: Math.max(...layout.zones.map((z) => z.rect.x1)),
    y1: Math.max(...layout.zones.map((z) => z.rect.y1)),
  };
  const rows = mesh.points.length;
  const cols = mesh.points[0].length;
  const hasGeom = mesh.maxX > mesh.minX && mesh.maxY > mesh.minY;
  const x0 = hasGeom ? mesh.minX : layout.sheet.x0;
  const x1 = hasGeom ? mesh.maxX : layout.sheet.x1;
  const y0 = hasGeom ? mesh.minY : layout.sheet.y0;
  const y1 = hasGeom ? mesh.maxY : layout.sheet.y1;
  return Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => {
      const x = x0 + (cols > 1 ? (c / (cols - 1)) * (x1 - x0) : 0);
      const y = y0 + (rows > 1 ? (r / (rows - 1)) * (y1 - y0) : 0);
      const [i0, i1, tx] = axisInterp(cx, x);
      const [j0, j1, ty] = axisInterp(cy, y);
      const v = (i: number, j: number) => planeAt(zoneAt(i, j), planeOf(i, j), x, y, area);
      const top = v(i0, j0) * (1 - tx) + v(i1, j0) * tx;
      const bot = v(i0, j1) * (1 - tx) + v(i1, j1) * tx;
      return top * (1 - ty) + bot * ty;
    }),
  );
}

// ---------------------------------------------------------------- annotate

type Rgb = [number, number, number];
const HIGH: Rgb = [40, 110, 235];
const CLOSE: Rgb = [235, 90, 40];
const GOOD: Rgb = [60, 190, 90];

function blend(img: RgbaImage, x: number, y: number, c: Rgb, a: number) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  for (let k = 0; k < 3; k++) img.data[o + k] = img.data[o + k] * (1 - a) + c[k] * a;
}

/** Rectified sheet with patches colour-coded (blue too high, orange too close, green right) and each zone's delta. */
export function annotateLadder(rect: RgbaImage, layout: LadderLayout, zones: ZoneResult[]): RgbaImage {
  const S = rect.width;
  const m = 28;
  const W = S + 2 * m;
  const out = createImage(W, W);
  for (let i = 0; i < W * W; i++) {
    out.data[i * 4] = out.data[i * 4 + 1] = out.data[i * 4 + 2] = 24;
    out.data[i * 4 + 3] = 255;
  }
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const s = (y * S + x) * 4;
      const d = ((y + m) * W + x + m) * 4;
      out.data[d] = rect.data[s];
      out.data[d + 1] = rect.data[s + 1];
      out.data[d + 2] = rect.data[s + 2];
    }
  const scoreOf = new Map(zones.flatMap((z) => z.patches.map((p) => [p.name, p.score] as const)));
  for (const s of layout.patches) {
    const p = rectPx(layout, s.clear, S, layout.frame ? 0.05 : 0.12, layout.frame ? 0.05 : 0.12);
    const sc = scoreOf.get(s.name) ?? 0;
    const col = Math.abs(sc) < LADDER_DEADBAND ? GOOD : sc > 0 ? HIGH : CLOSE;
    const a = Math.min(0.5, 0.15 + 0.25 * Math.min(1, Math.abs(sc)));
    for (let y = p.y0; y < p.y1; y++) for (let x = p.x0; x < p.x1; x++) blend(out, x + m, y + m, col, a);
  }
  const scale = S >= 700 ? 2 : 1;
  for (const z of zones) {
    const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
    const zp = rectPx(layout, zr.rect, S);
    const lineCol: Rgb = z.status === "ok" ? [255, 255, 255] : z.status === "out_of_range" ? [255, 60, 60] : [255, 210, 80];
    // Zone frame.
    for (let x = zp.x0; x < zp.x1; x++) {
      blend(out, x + m, zp.y0 + m, lineCol, 0.8);
      blend(out, x + m, zp.y1 - 1 + m, lineCol, 0.8);
    }
    for (let y = zp.y0; y < zp.y1; y++) {
      blend(out, zp.x0 + m, y + m, lineCol, 0.8);
      blend(out, zp.x1 - 1 + m, y + m, lineCol, 0.8);
    }
    const label =
      (z.status === "out_of_range" ? (z.direction === "raise" ? ">" : "<") : "") +
      (z.delta > 0 ? "+" : "") +
      z.delta.toFixed(3).replace(/^(-?)0\./, "$1.");
    const tw = textWidth(label, scale);
    const tx = Math.round((zp.x0 + zp.x1) / 2 - tw / 2) + m;
    const ty = Math.round((zp.y0 + zp.y1) / 2 - 2.5 * scale) + m;
    for (let y = ty - 3; y < ty + 5 * scale + 3; y++) for (let x = tx - 3; x < tx + tw + 3; x++) blend(out, x, y, [0, 0, 0], 0.55);
    drawText(out, label, tx, ty, scale, lineCol);
  }
  drawText(out, "FRONT", Math.round(W / 2 - textWidth("FRONT", 2) / 2), W - 12, 2, [255, 210, 80], false);
  drawText(out, "BACK", Math.round(W / 2 - textWidth("BACK", 2) / 2), 4, 2, [255, 210, 80], false);
  return out;
}

// ---------------------------------------------------------------- orchestration

export interface LadderAnalyzeInput {
  image: RgbaImage;
  layout: LadderLayout;
  mesh: BedMesh;
  corners?: SheetCorners;
  options?: Partial<LadderOptions>;
  /** Skip the annotated PNG (tests). */
  annotate?: boolean;
}

/** Manual corners: the fiducial must score at least this, and beat every other orientation by this much. */
const MANUAL_FIDUCIAL_MIN_SCORE = 0.15;
const MANUAL_FIDUCIAL_MIN_MARGIN = 0.1;

/** Largest in-zone gradient the fit considers, mm/mm: 3/4 of the ladder's span across one zone, at most 0.004. */
export function maxZoneGradient(layout: LadderLayout) {
  const o = layout.params.offsets;
  const zoneSize = layout.patch * o.length;
  return Math.min(0.004, (0.75 * (o[o.length - 1] - o[0])) / zoneSize);
}

export function analyzeLadder(input: LadderAnalyzeInput, encodePng?: (img: RgbaImage) => Uint8Array): LadderAnalysis {
  const { image, layout, mesh } = input;
  const maxDelta = input.options?.maxDelta ?? LADDER_DEFAULT_MAX_DELTA;
  const step = input.options?.step ?? 0.005;
  if (!(maxDelta > 0 && maxDelta <= LADDER_MAX_DELTA_CAP)) throw new Error(`max_delta must be in (0, ${LADDER_MAX_DELTA_CAP}]`);
  if (!(step > 0 && step <= 0.05)) throw new Error("step must be in (0, 0.05]");

  let corners: SheetCorners;
  let cornersSource: "auto" | "manual";
  let orientation: LadderAnalysis["orientation"];
  let outlineProblem: string | null = null;
  if (input.corners) {
    corners = input.corners;
    cornersSource = "manual";
    orientation = { score: 0, margin: 0, agreesWithCorners: true }; // set after the lattice registration below
  } else {
    const loc = locateLadder(image, layout);
    corners = loc.corners;
    cornersSource = "auto";
    orientation = { ...loc.orientation, agreesWithCorners: true };
    outlineProblem = loc.outlineProblem;
  }

  const rect = rectify(image, corners, LADDER_ANALYSIS_SIZE);
  const ring = screenRing(image, corners, LADDER_ANALYSIS_SIZE, layout);
  // The band check also takes a ring from two sides: past a misplaced edge the ring on the trailing side lies on
  // the sheet itself, so a bezel along the misplaced side left no ring and the weaker no-ring rule.
  const reg = registerLattice(rect, layout, ring ?? screenRing(image, corners, LADDER_ANALYSIS_SIZE, layout, 2), !ring);
  {
    // Check the corners (manual, or auto-oriented) against the fiducial, where the lattice registration puts it.
    const scores = orientationScores(rect, layout, reg.field);
    const best = scores.indexOf(Math.max(...scores));
    const sorted = [...scores].sort((a, b) => b - a);
    const margin = scores[0] - sorted[1];
    // Identity must clearly win: a fiducial that is not where the corners put it scores near 0 everywhere.
    orientation = { score: round3(scores[0]), margin: round3(margin), agreesWithCorners: !outlineProblem && best === 0 && scores[0] >= MANUAL_FIDUCIAL_MIN_SCORE && margin >= MANUAL_FIDUCIAL_MIN_MARGIN };
    // The notch alone is ambiguous when a patch elsewhere is torn in half (real v1.5.3 photo of 2026-12-19: a
    // front-right patch torn across scored 0.14 against the notch's 0.19, in the mirrored reading). The Latin
    // squares tell mirrored readings apart: read as printed, patches of one offset in a zone share a thickness,
    // so a brightness; mirrored, the offsets are scrambled. The notch then only has to beat the readings the
    // squares cannot exclude (with the default squares: the 180° turn and the two transposes).
    // Only with the lattice registered (the fallback without ribs keeps the council's plain fiducial bar: there the
    // corners alone place the windows). A remaining rival counts as evidence against itself only when its own
    // fiducial patch was read: a rival whose fiducial patch is missing would show no notch even if it were the
    // true reading (review: a 180° error with the true fiducial patch see-through and notch-like tears at the
    // identity and mirror positions was accepted once the mirrors were excluded, and lowered zones needing +0.025).
    if (!orientation.agreesWithCorners && !outlineProblem && reg.info.applied && best === 0 && scores[0] >= MANUAL_FIDUCIAL_MIN_SCORE) {
      const st = orientationStructure(image, corners, layout);
      // A rival's fiducial window clearly darker than its reference strip (score < STRUCTURE_RIVAL_MIN_SCORE) has
      // something lying on it (a fold, a blob): it shows no notch whether or not it is the true reading (council A').
      if (st && st.allowed.every((a, o) => o === 0 || !a || (st.fiducialRead[o] && scores[o] >= STRUCTURE_RIVAL_MIN_SCORE))) {
        const rivals = scores.map((v, o) => (o > 0 && st.allowed[o] ? v : -Infinity));
        const m2 = scores[0] - Math.max(...rivals);
        // Fewer rivals, so a smaller absolute margin, but the notch must still score twice the best of them
        // (the photo above at half resolution: 0.168 against a transpose's 0.072).
        if (st.allowed[0] && m2 >= STRUCTURE_FIDUCIAL_MIN_MARGIN && scores[0] >= STRUCTURE_FIDUCIAL_RATIO * Math.max(0, ...rivals)) {
          orientation = { score: round3(scores[0]), margin: round3(m2), agreesWithCorners: true, byStructure: st.excluded };
        }
      }
    }
  }
  const scoreInfo: { ambiguousScreen?: boolean; screen?: number } = {};
  const scores = patchScores(rect, layout, reg.field, ring, scoreInfo);
  // An underexposed photo compresses screen and plastic into a few grey levels: the missing-patch tests
  // need a clear step (council round 8: 25 % exposure, screen 61 → 0 of 108 missing found, +0.02 everywhere).
  const darkRefused = (scoreInfo.screen ?? 255) < LADDER_MIN_SCREEN_LEVEL;
  const screenRefused = darkRefused || (!ring && !!scoreInfo.ambiguousScreen);
  // The fiducial is an empty window: a missing patch elsewhere looks the same, and a missing fiducial
  // patch leaves nothing to check. Auto corners must find it clearly (else the sheet may be read rotated
  // or mirrored: every zone uncertain); manual corners are trusted when the fiducial patch itself is gone.
  const fidIdx = layout.patches.findIndex((p) => p.cell.x0 <= layout.fiducial.x0 && p.cell.x1 >= layout.fiducial.x1 && p.cell.y0 <= layout.fiducial.y0 && p.cell.y1 >= layout.fiducial.y1);
  const fiducialPatchMissing = fidIdx >= 0 && !!scores[fidIdx].missing;
  // The fiducial found by the check itself (before trusting manual corners over a missing fiducial patch).
  const fiducialFound = orientation.agreesWithCorners;
  if (cornersSource === "manual" && fiducialPatchMissing) orientation = { ...orientation, agreesWithCorners: true };
  const autoOrientationWeak = cornersSource === "auto" && !orientation.agreesWithCorners;
  // The texture reading needs the extrusion lines (0.45 mm pitch) resolved in the SOURCE photo: at about one
  // pixel per pitch they alias into a smooth-looking patch and a too-high zone read as too close at full
  // confidence (council: 2.2 px/mm, truth −0.02 → +0.02 everywhere). Real photos so far: 4.6–5.3 px/mm.
  const sourcePxPerMm = (() => {
    const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    const w = layout.sheet.x1 - layout.sheet.x0;
    const h = layout.sheet.y1 - layout.sheet.y0;
    return Math.min(d(corners.frontLeft, corners.frontRight) / w, d(corners.backLeft, corners.backRight) / w, d(corners.frontLeft, corners.backLeft) / h, d(corners.frontRight, corners.backRight) / h);
  })();
  const resolutionRefused = sourcePxPerMm < LADDER_MIN_PX_PER_MM;
  // And resolved means sharp: blur wipes out the 0.45 mm gaps of too-high patches while the coarser ridges of
  // too-close ones survive, so a blurred photo reads too high, at full confidence (council round 5: σ 1.6 px
  // + JPEG 40, truth −0.045 → +0.014 at 0.88; a texture floor alone let it through). Measured on the seams of
  // the rectified photo the texture is read from, per axis (seamBlurMm).
  const seamBlur = resolutionRefused ? { x: null, y: null, zones: [] } : seamBlurMm(rect, layout, reg.field);
  // Across the lines (y) must be measured; along them (x) counts when it can be: blur along the lines does not
  // flatten their gaps, and patches printed edge to edge without a frame show few vertical seams (7 of ~120 on
  // the small no-frame ladder).
  const worstBlur = seamBlur.y === null ? null : Math.max(seamBlur.y, seamBlur.x ?? 0);
  const blurRefused = !resolutionRefused && !(worstBlur !== null && worstBlur <= LADDER_MAX_SEAM_BLUR_MM);
  // Zones blurred locally (the sheet as a whole passes): uncertain, with the reason.
  const blurZones = new Map<number, number>();
  if (!resolutionRefused && !blurRefused)
    seamBlur.zones.forEach((z, k) => {
      const w = Math.max(z.y ?? Infinity, z.x ?? 0);
      if (!(w <= LADDER_MAX_SEAM_BLUR_MM)) blurZones.set(k, w);
    });
  const orientationRefused = !orientation.agreesWithCorners || resolutionRefused || blurRefused || screenRefused;
  // Absent ribs (not displaced ones): the fiducial itself must be found by the check, and its patch must
  // be there: a "notch" in a patch classed missing can be a torn patch elsewhere on a sheet read rotated
  // (council v1.5.3: a synthetic damaged sheet gave +0.02 at confidence 0.6 where the truth was -0.03).
  // The real v1.5.2 photo's fiducial patch is a see-through -0.06 one, classed missing: it is refused too.
  // Only with corners given by hand: an automatic outline of a sheet torn enough to lose its ribs is suspect.
  // Faint ribs found on the corners' grid in every zone (any corners: the ribs found confirm them).
  const noRibsFallback =
    !!layout.frame &&
    !reg.info.applied &&
    ((cornersSource === "manual" && !!reg.info.ribsAbsent) || !!reg.info.ribsOnGrid) &&
    fiducialFound &&
    !fiducialPatchMissing;
  const { offsets } = layout.params;
  const offsetStep = (offsets[offsets.length - 1] - offsets[0]) / (offsets.length - 1);
  const flatZoneSet = new Set<number>();
  const refusals = new Map<number, string>();
  const zonesFrom = (scores: ReturnType<typeof patchScores>, record = false): ZoneResult[] => layout.zones.map((zone, k) => {
    const idx = layout.patches.map((p, i) => (p.zx === zone.zx && p.zy === zone.zy ? i : -1)).filter((i) => i >= 0);
    // The offset whose patches are the smoothest is the right one (textureZone). A missing patch says
    // only "not right": did not stick (too high), or a thin see-through / torn film (too close); it
    // counts only where no sibling at its offset was read.
    const fit0 = textureZone(
      idx.map((i) => ({ offset: layout.patches[i].offset, texture: scores[i].missing ? null : (scores[i].texture ?? null), level: scores[i].level, bright: scores[i].bright, x: (layout.patches[i].rect.x0 + layout.patches[i].rect.x1) / 2, y: (layout.patches[i].rect.y0 + layout.patches[i].rect.y1) / 2 })),
      offsets,
      offsetStep,
    );
    if (record && fit0.flat) flatZoneSet.add(k);
    if (record && fit0.refusal) refusals.set(k, fit0.refusal);
    const zb = blurZones.get(k);
    if (record && zb !== undefined) refusals.set(k, `blurred there (seam edges ${round2(zb)} mm, at most ${LADDER_MAX_SEAM_BLUR_MM}): out of focus or moved`);
    // With the frame, scores from windows that may sit on the ribs are not trusted; nor any score
    // when manual corners disagree with the fiducial (rotated/mirrored: the lattice is symmetric).
    // Exception: the ribs are absent (nothing to sit on) and the fiducial is clearly where the
    // corners put it: then the corners alone place the windows, at lower confidence.
    // Without ribs an out-of-range zone is not trusted either: a window straddling the neighbouring
    // patch (corners a few mm off) looks exactly like it.
    const fit =
      (layout.frame && !reg.info.applied && !noRibsFallback) || orientationRefused || blurZones.has(k) || (noRibsFallback && fit0.status === "out_of_range")
        ? { ...fit0, status: "uncertain" as const, confidence: 0, edge: undefined, direction: undefined, beyond: undefined }
        : noRibsFallback
          ? { ...fit0, confidence: round2(fit0.confidence * NO_RIBS_CONFIDENCE), ...(fit0.confidence * NO_RIBS_CONFIDENCE < LADDER_MIN_CONFIDENCE ? { status: "uncertain" as const, edge: undefined, direction: undefined, beyond: undefined } : {}) }
          : fit0;
    const readAt = new Set(idx.filter((i) => !scores[i].missing).map((i) => layout.patches[i].offset));
    const smoothest = fit0.smoothest;
    // Per-patch signed reading, relative to the zone's answer (or its smoothest offset when uncertain).
    const ref = fit.status === "uncertain" ? smoothest : fit.delta;
    const full = Math.log(LADDER_FULL_RISE);
    const patches = idx.map((i) => {
      const s = scores[i];
      const o = layout.patches[i].offset;
      if (s.missing) {
        // Counted as "not right" when no sibling at its offset was read; shown on its side of the answer.
        const side = ref === null || o >= ref ? 1 : -1;
        return readAt.has(o) ? { ...s, score: side * MISSING_SCORE, ignored: true } : { ...s, score: side * MISSING_SCORE };
      }
      if (ref === null || s.texture === undefined) return { ...s, score: 0 };
      const rough = Math.max(0, Math.log(Math.max(1e-3, s.texture)) - fit0.floor) / full;
      const side = Math.abs(o - ref) < offsetStep / 4 ? 0 : Math.sign(o - ref);
      return { ...s, score: round3(side * Math.min(MISSING_SCORE, rough)) };
    });
    return {
      zx: zone.zx,
      zy: zone.zy,
      // An unreadable zone gets no correction (not the ladder's midpoint, which
      // is non-zero on an asymmetric ladder).
      delta: fit.status === "uncertain" ? 0 : round3(fit.delta),
      gx: 0,
      gy: 0,
      gradientFitted: false,
      status: fit.status,
      direction: fit.direction,
      edge: fit.edge,
      ...(fit.status === "out_of_range" && fit.beyond !== undefined ? { beyond: round3(fit.beyond) } : {}),
      ...(fit0.smoothest !== null ? { smoothest: fit0.smoothest } : {}),
      confidence: fit.confidence,
      residual: fit.residual,
      patches,
    };
  });
  let zones = zonesFrom(scores, true);
  // An out-of-range zone gets the ladder's end only when all its patches agree that the truth lies past it.
  zones = zones.map((z, k) => {
    if (z.status !== "out_of_range") return z;
    const why = endInconsistency(z, false);
    if (why === null) return z;
    refusals.set(k, why);
    return { ...z, status: "uncertain" as const, delta: 0, confidence: 0, edge: undefined, direction: undefined, beyond: undefined };
  });
  let unstable = 0;
  const unstableZones = new Set<number>();
  if (noRibsFallback) {
    // Nothing but the corners places the windows: re-read with the corners moved by
    // NO_RIBS_STABILITY_MM (the whole sheet along each axis, and each corner outward). A zone whose
    // answer flips sign, moves more than half a step, or stops being readable in most re-reads is
    // reported uncertain (corners a few mm off moved windows onto the neighbouring patch).
    const reads = noRibsPerturbations(corners, layout).map((c) => zonesFrom(patchScores(rectify(image, c, LADDER_ANALYSIS_SIZE), layout, null, screenRing(image, c, LADDER_ANALYSIS_SIZE, layout))));
    zones = zones.map((z, k) => {
      if (z.status === "uncertain") return z;
      const others = reads.map((r) => r[k]).filter((o) => o.status !== "uncertain");
      const flips = others.some((o) => (o.delta > 0.005 && z.delta < -0.005) || (o.delta < -0.005 && z.delta > 0.005) || Math.abs(o.delta - z.delta) > offsetStep / 2);
      if (!flips && others.length * 2 >= reads.length) return z;
      unstable++;
      unstableZones.add(k);
      return { ...z, status: "uncertain" as const, delta: 0, gx: 0, gy: 0, confidence: 0, edge: undefined, direction: undefined, beyond: undefined };
    });
  }
  // A global shift is a strong instruction: never from windows placed by the corners alone.
  const globalShift = noRibsFallback ? null : detectGlobalShift(zones, layout.params.offsets);
  // Every readable zone beyond the same end, but some zones unreadable: no global shift is claimed (an unreadable
  // zone supplies no evidence), only the pointer to the coarse test — and no local correction either (council
  // round 8: 8 zones clamped at −0.06 and a hole of 0 at the unreadable one is the distorted mesh the global
  // shift avoids).
  const unread = zones.filter((z) => z.status === "uncertain").length;
  const readableZones = zones.filter((z) => z.status !== "uncertain");
  // Also with every zone readable when the global shift was refused (torn zone, or end patches that disagree:
  // council round 9 — a local pit read as "+0.06 everywhere" put +0.06 on 256 points, 16 of them needing −0.05…−0.12).
  const farSide = !globalShift && readableZones.length ? (["lower", "raise"] as const).find((d) => readableZones.every((z) => z.status === "out_of_range" && z.direction === d)) : undefined;
  // A global shift is not a mesh error: no local correction (it would be distorted by the clamp at the ladder's end).
  const cap = Math.min(maxDelta, LADDER_MAX_STEP_PER_PRINT);
  const capped = zones.filter((z) => z.status !== "uncertain" && Math.abs(z.delta) > cap + 1e-9);
  // Every bound after the rounding (council round 12: rounding after the clamp gave +0.015 at max_delta 0.013, +0.039
  // at step 0.039, and points past their own zone's reading): round, cap, then keep each point between 0 and its zone.
  const clampCap = (v: number) => Math.max(-cap, Math.min(cap, v));
  const deltas = ownZoneClamp(
    layout,
    zones,
    mesh,
    zonesToMesh(layout, zones, mesh).map((row) => row.map((v) => (globalShift || farSide ? 0 : clampCap(roundTo(clampCap(v), step))))),
  ).map((row) => row.map((v) => Number(v.toFixed(6)) || 0));
  const corrected: BedMesh = {
    ...mesh,
    points: mesh.points.map((row, r) => row.map((v, c) => Number((v + deltas[r][c]).toFixed(6)))),
  };

  const mmPerUnit = ladderMmPerUnit(layout, zones);
  const out = zones.filter((z) => z.status === "out_of_range");
  const edges = zones.filter((z) => z.status !== "out_of_range" && z.edge);
  let suggestion: string | null = null;
  if ((out.length || edges.length) && !farSide) {
    const way = (z: ZoneResult) => z.direction ?? z.edge;
    const lower = [...out, ...edges].filter((z) => way(z) === "lower").length;
    const raise = out.length + edges.length - lower;
    const h = layout.params.layerHeight;
    const frameCeil = round3(h - FRAME_LAYER2_CLEARANCE);
    const wider = widerOffsets(offsets, lower > 0, raise > 0, h, !!layout.frame);
    const lo = offsets[0];
    const hi = offsets[offsets.length - 1];
    // Wider in a needed direction by at least half a step?
    const half = offsetStep / 2 - 1e-9;
    const gainsLow = lower > 0 && wider[0] < lo - half;
    const gainsHigh = raise > 0 && wider[wider.length - 1] > hi + half;
    const limits: string[] = [];
    if (raise > 0 && !gainsHigh && layout.frame) {
      limits.push(`it cannot go higher with the binding frame (highest offset <= layer height - ${FRAME_LAYER2_CLEARANCE} = ${frameCeil} mm): to test higher, generate with frame: false or slice with a thicker layer`);
    }
    if (lower > 0 && !gainsLow) {
      limits.push(`it cannot go lower: layer height + lowest offset must stay >= ${LADDER_MIN_CLEARANCE} mm; to test lower, slice with a thicker first layer`);
    }
    suggestion =
      `${out.length} zone(s) out of range and ${edges.length} at the ladder's end (${lower} need lowering toward/beyond ${lo}, ` +
      `${raise} raising toward/beyond ${hi}). ` +
      // With a global shift nothing is applied (council round 11: "Apply this correction" sat under the diagnosis).
      (globalShift ? `No correction is returned from this ladder` : `Apply this correction (it moves every point by at most ${cap} mm this print)`) +
      (gainsLow || gainsHigh
        ? `${globalShift ? "; after the coarse Z test, if needed," : ", then"} print a wider ladder, e.g. offsets ${JSON.stringify(wider)}` +
          (!layout.frame && wider[wider.length - 1] > frameCeil + 1e-9 ? ` with frame: false again (with the frame the highest offset is limited to ${frameCeil} mm)` : "")
        : "") +
      (limits.length ? `; this ladder ${limits.join("; and ")}.` : ".");
  }
  if (outlineProblem) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `The automatically detected outline does not have the sheet's shape (${outlineProblem}: torn edges, strings or the background pulled a corner off), so it is not used and every zone is reported uncertain: pass the sheet's corners (front-left = the bed's front-left).`;
  } else if (autoOrientationWeak) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `The fiducial (the notch in the front-left zone) was not clearly found (score ${orientation.score}, margin ${orientation.margin}; missing patches can look like it), so the sheet's orientation is unknown and every zone is reported uncertain: pass the sheet's corners (front-left = the bed's front-left).`;
  } else if (resolutionRefused) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `The photo has only ${round2(sourcePxPerMm)} px per mm on the sheet (at least ${LADDER_MIN_PX_PER_MM} needed): the extrusion lines (0.45 mm apart) are not resolved, so their texture cannot be read and every zone is reported uncertain. Photograph the sheet closer or at a higher resolution (the sheet should span at least ${Math.ceil(LADDER_MIN_PX_PER_MM * (layout.sheet.x1 - layout.sheet.x0))} px).`;
  } else if (blurRefused) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      (worstBlur === null
        ? "The edges at the patch seams could not be measured (too few clear dark-to-bright steps where the corners put them), so the photo's sharpness is unknown and every zone is reported uncertain: check the corners and photograph the sheet on the lit screen."
        : `The photo is too blurred: the edges at the patch seams spread over ${round2(worstBlur)} mm ${seamBlur.y! >= (seamBlur.x ?? 0) ? "across" : "along"} the extrusion lines beyond what the pixels explain (at most ${LADDER_MAX_SEAM_BLUR_MM}), so the lines (0.45 mm apart) are smeared and every zone is reported uncertain. Hold the camera still, focus on the sheet, and avoid strong JPEG compression.`);
  } else if (darkRefused) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `The photo is too dark: the lit screen measures ${Math.round(scoreInfo.screen ?? 0)} of 255 (at least ${LADDER_MIN_SCREEN_LEVEL}), too few grey levels to tell bare screen from plastic; every zone is reported uncertain. Rephotograph with the screen brighter or a longer exposure (not overexposed plastic).`;
  } else if (screenRefused) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      "The patch windows split into a bright and a dark group, but no lit screen is in view around the sheet, so bare screen (missing patches) cannot be told from shadowed or noisy plastic and every zone is reported uncertain: photograph the sheet with a few mm of lit screen visible around it.";
  } else if (orientationRefused) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      "The fiducial (the notch in the front-left zone) is not where the given corners put it (they look rotated, mirrored or shifted), so every zone is reported uncertain: check which corner is which (front-left = the bed's front-left), or omit corners to detect them.";
  }
  if (fiducialPatchMissing && cornersSource === "manual") {
    suggestion = (suggestion ? suggestion + " " : "") + "The fiducial patch is missing: the orientation is taken from the given corners as they are.";
  }
  if (layout.frame && !reg.info.applied && (reg.info.ribsOnGrid || (cornersSource === "manual" && reg.info.ribsAbsent)) && fiducialFound && fiducialPatchMissing) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      "The ribs found sit on the corners' grid, but the fiducial patch (front-left zone, row " +
      layout.params.offsets.length +
      ", column 2) looks missing or see-through, so the notch cannot anchor a reading from the corners alone (a torn patch elsewhere could look like it): every zone is reported uncertain. A sharper backlit photo, where more ribs show, lets the lattice registration place the patches.";
  }
  if (noRibsFallback) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `Lattice registration: ${reg.info.note}. The fiducial is where the ${cornersSource === "manual" ? "given" : "detected"} corners put it (score ${orientation.score}), so the patches are read from the corners alone, with zone confidence × ${NO_RIBS_CONFIDENCE}; zones that change with the corners moved by ${NO_RIBS_STABILITY_MM} mm (${unstable}) or read out of range are reported uncertain, and no global shift is inferred. Check the annotated image.`;
  } else if (layout.frame && (!reg.info.applied || reg.info.note)) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `Lattice registration: ${reg.info.note}. If the zone results look implausible, pass the sheet's corners manually (corners) or rephotograph flatter and sharper.`;
  }
  const missingPatches = zones.reduce((a, z) => a + z.patches.filter((p) => p.missing).length, 0);
  if (missingPatches) {
    const ignoredPatches = zones.reduce((a, z) => a + z.patches.filter((p) => p.ignored).length, 0);
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `${missingPatches} of ${layout.patches.length} patches look missing, detached or see-through; ` +
      (ignoredPatches < missingPatches
        ? `${missingPatches - ignoredPatches} count as "not right" at their offset (no other patch of that offset in the zone was read; too high ones did not stick, too close ones are see-through or torn)`
        : "none is used") +
      (ignoredPatches ? `, ${ignoredPatches} are left out (a patch at the same offset in the zone was read)` : "") +
      ".";
  }
  if (globalShift) {
    const x = globalShift.atLeast;
    suggestion =
      `GLOBAL SHIFT: all ${globalShift.zones} zones are beyond the ladder on the same side: the nozzle is too ${globalShift.direction === "lower" ? "HIGH" : "CLOSE"} everywhere, by at least ${Math.abs(x).toFixed(3)} mm. ` +
      `No local mesh correction is returned (deltas 0, mesh unchanged), and the ladder gives no position_endstop value: it cannot tell a global error from a local defect smaller than a zone. ` +
      `Measure the global Z with the coarse Z test (generate_coarse_test), correct position_endstop from that, then print the ladder again.` +
      (suggestion ? ` (Details: ${suggestion})` : "");
  }
  if (farSide) {
    const end = farSide === "lower" ? offsets[0] : offsets[offsets.length - 1];
    // A direction only when the end itself is on that side of 0 (council round 8: offsets −0.10…−0.04 read beyond
    // the high end is "above −0.04", still possibly too HIGH, not "too close").
    const sideKnown = farSide === "lower" ? end < 0 : end > 0;
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `Every readable zone (${readableZones.length}) is beyond the ladder's ${farSide === "lower" ? "low" : "high"} end (${end})${unread ? ` and ${unread} zone(s) could not be read` : ", but not consistently enough for a global shift (missing patches, or patches at the end offset that disagree inside a zone)"}${sideKnown ? `: the nozzle may be too ${farSide === "lower" ? "HIGH" : "CLOSE"} everywhere` : ""}. No global shift and no local correction are applied from a partial reading (the mesh is unchanged): run the coarse Z test (generate_coarse_test) to measure it.`;
  }
  // Uncertain because every offset reads right (per-offset medians inside the deadband): the error there is
  // within the ladder's resolution, which is not the same as an unreadable photo. Not when the whole
  // reading was refused above, nor for zones dropped as unstable.
  const refusedAll = (!!layout.frame && !reg.info.applied && !noRibsFallback) || orientationRefused;
  const flatZones = refusedAll ? 0 : zones.filter((z, k) => z.status === "uncertain" && !unstableZones.has(k) && flatZoneSet.has(k)).length;
  if (flatZones && !globalShift) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `${flatZones} zone(s) look the same at every offset (${offsets[0]}…${offsets[offsets.length - 1]}): either all are right (the error there is within the ladder's resolution), or all equally wrong (the nozzle far off on one side: run the coarse Z test), or the photo shows too little texture; they get no correction.`;
  }
  const refusedZones = refusedAll ? [] : [...refusals].filter(([k]) => zones[k].status === "uncertain" && !unstableZones.has(k));
  if (refusedZones.length && !globalShift) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `Not read: ${refusedZones.map(([k, why]) => `zone ${zones[k].zx},${zones[k].zy}: ${why}`).join("; ")}.`;
  }
  if (unread - flatZones && !globalShift) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      (refusedAll
        ? `${unread} zone(s) are reported uncertain (see above) and get no correction.`
        : `${unread - flatZones} zone(s) could not be read (too little contrast, or unstable) and get no correction; check the annotated image, or rephotograph backlit.`);
  }
  if (!globalShift && !farSide && capped.length && deltas.flat().some((v) => v !== 0)) {
    suggestion =
      (suggestion ? suggestion + " " : "") +
      `Capped: ${capped.length} zone(s) read beyond ±${cap} mm (${capped.map((z) => `${z.zx},${z.zy}: ${z.delta > 0 ? "+" : ""}${z.delta}`).join("; ")}); every mesh point moves by at most ${cap} mm per print. Apply this, print another ladder and analyse it again to continue.`;
  }
  const flat = deltas.flat();
  if (flat.some((v) => v !== 0)) suggestion = (suggestion ? suggestion + " " : "") + LADDER_LIMITS;
  const result: LadderAnalysis = {
    mesh: serializeMesh(globalShift || farSide ? mesh : corrected),
    meshName: mesh.name,
    deltas,
    zones,
    corners,
    cornersSource,
    orientation,
    registration: layout.frame ? reg.info : null,
    mmPerUnit,
    summary: {
      zones: zones.length,
      ok: zones.filter((z) => z.status === "ok").length,
      outOfRange: out.length,
      uncertain: zones.filter((z) => z.status === "uncertain").length,
      maxRaise: Math.max(0, ...flat),
      maxLower: Math.min(0, ...flat),
      missingPatches,
    },
    globalShift,
    suggestion,
    options: { maxDelta, step },
  };
  if (input.annotate !== false && encodePng) {
    result.annotatedPng = encodePng(annotateLadder(rectify(image, corners, LADDER_ANNOTATED_SIZE), layout, zones));
  }
  return result;
}

/**
 * Why an out-of-range zone's patches do not all say "past the end" (null: they do). Every patch at the end offset
 * must be smoother than the neighbour offset's median: one rough end patch is a part of the zone the end does not
 * fit (council round 9: a pit in one zone's corner, −0.05…−0.12, with every zone read "+0.06" gave "raise ≥ 0.02").
 * Every offset's patches must agree within GLOBAL_SHIFT_MAX_SPREAD: a part of the zone printed at another height
 * shows as patches of one offset far smoother or rougher than their siblings (round 9: a pit in a zone corner, no
 * +0.06 patch in it, its −0.06 patch 2.6 against 7.3–8.3). Used for the global shift and, since round 10, for
 * every out-of-range zone (that pit with one other zone read in range put +0.06 on 16 points needing −0.05…−0.12).
 */
export function endInconsistency(z: ZoneResult, strict = true): string | null {
  if (!z.patches?.length || z.smoothest === null || z.smoothest === undefined) return null;
  const at = (o: number) => z.patches.filter((p) => !p.missing && p.texture !== undefined && p.texture !== null && Math.abs(p.offset - o) < 1e-9).map((p) => p.texture as number);
  const end = at(z.smoothest);
  const others = [...new Set(z.patches.filter((p) => !p.missing).map((p) => p.offset))].filter((o) => Math.abs(o - z.smoothest!) > 1e-9);
  // A patch missing at the end offset or its neighbour: a part of the zone printed so far off that it did not
  // stick or tore, which is not "a little past the end" (round 10: the pit's corner patches missing, the rest +0.06).
  const all = [...new Set(z.patches.map((p) => p.offset))].sort((p, q) => p - q);
  const ei = all.findIndex((o) => Math.abs(o - z.smoothest!) < 1e-9);
  const near = all.filter((_, i) => Math.abs(i - ei) <= 1);
  const lostNear = z.patches.filter((p) => p.missing && near.some((o) => Math.abs(o - p.offset) < 1e-9));
  if (lostNear.length) return `${lostNear.length} patch(es) missing at the end offset (${z.smoothest}) or next to it: part of the zone printed far off`;
  if (!end.length || !others.length) return null;
  const nb = others.reduce((a, o) => (Math.abs(o - z.smoothest!) < Math.abs(a - z.smoothest!) ? o : a));
  const n = at(nb).sort((p, q) => p - q);
  if (!n.length) return null;
  const nMed = n.length % 2 ? n[n.length >> 1] : (n[n.length / 2 - 1] + n[n.length / 2]) / 2;
  // Strict (global shift) only: one odd end patch (a window on an edge, synthetic no-frame zone 0,2: 3.13 among
  // 0.24–0.32) is too common for a local veto; the far-offset spread below catches a part of the zone elsewhere.
  if (strict && Math.max(...end) >= nMed) return `a patch at the end offset (${z.smoothest}) is not smoother than the neighbouring offset (${nb}): part of the zone does not lie past the end`;
  // Offsets two or more steps from the end: patches next to the end scatter widely on real photos (B, A: the
  // +0.02 patches of zones read past +0.06 differ 3–5×), while a far patch much smoother than its siblings means
  // a part of the zone lies near its offset.
  for (const o of all.filter((_, i) => Math.abs(i - ei) >= 2)) {
    const t = at(o);
    if (t.length >= 2 && Math.max(...t) > GLOBAL_SHIFT_MAX_SPREAD * Math.max(1e-3, Math.min(...t)))
      return `the patches at ${o} differ more than ${GLOBAL_SHIFT_MAX_SPREAD}× in texture: part of the zone printed at another height`;
  }
  return null;
}

/**
 * Every zone beyond the ladder on one side = a global Z error (a re-tightened print head, a changed nozzle), not a
 * mesh error. Reporting a shift changes no mesh point and gives no value to apply (council round 10: a pit smaller
 * than a zone read "raise ≥ 0.02" everywhere; the coarse Z test measures the global Z); it still needs a
 * measured comparison in EVERY zone (v1.5.4 council round 7): any uncertain zone vetoes it — whatever made it
 * uncertain (no patches left, one offset left, a refused texture curve), it supplies no evidence that the truth lies
 * past the end there (round 5–7: a column read inside the ladder, refused for a 0.12 gap, left with only its −0.06
 * or +0.06 patches, or refused for a two-valley curve each gave "raise/lower ≥ 0.02" that worsened it). When the
 * nozzle is far off, most zones are unreadable: the suggestion then points to the coarse Z test instead.
 * At least 2 zones; each must be out of range on the same side, and the bound is each zone's nearest READ offset
 * next to its smoothest one (texture grows monotonically with |offset − truth| on each side, whatever the slopes;
 * a neighbour whose patches are all missing bounds nothing).
 */
export function detectGlobalShift(zones: ZoneResult[], offsets?: number[]): GlobalShift | null {
  if (zones.length < 2 || zones.some((z) => z.status === "uncertain")) return null;
  // Every zone must be covered: patches missing over part of a zone mean that part did not print right
  // (council round 8: a 3×3 block missing in one zone, its back corner −0.12, read "raise ≥ 0.02" from the
  // surviving front row and left column).
  if (zones.some((z) => z.patches?.length && z.patches.filter((p) => p.missing).length > GLOBAL_SHIFT_MAX_MISSING * z.patches.length)) return null;
  if (zones.some((z) => endInconsistency(z, true) !== null)) return null;
  // Offsets with a patch actually read in the zone (null: no patch list, every offset counts).
  const readIn = (z: ZoneResult) => (z.patches?.length ? z.patches.filter((p) => !p.missing).map((p) => p.offset) : null);
  for (const dir of ["lower", "raise"] as const) {
    if (!zones.every((z) => z.status === "out_of_range" && z.direction === dir)) continue;
    const bound = (z: ZoneResult) => {
      const s = z.smoothest;
      if (!offsets || s === null || s === undefined) return z.beyond ?? z.delta;
      const read = readIn(z) ?? offsets;
      return dir === "lower" ? Math.min(...read.filter((o) => o > s + 1e-9)) : Math.max(...read.filter((o) => o < s - 1e-9));
    };
    const bounds = zones.map(bound);
    const atLeast = round3(dir === "lower" ? Math.max(...bounds) : Math.min(...bounds));
    // Only a correction toward the side it names: a one-sided ladder (all offsets negative, read "too
    // close") does not tell how much to raise, and its end would lower the nozzle.
    if (!Number.isFinite(atLeast) || (dir === "lower" ? !(atLeast < -GLOBAL_SHIFT_CONTRA) : !(atLeast > GLOBAL_SHIFT_CONTRA))) return null;
    return { direction: dir, atLeast, zones: zones.length, readable: zones.length };
  }
  return null;
}

/**
 * A wider ladder (same count, twice the spacing) shifted toward the side that
 * ran out, kept within ±LADDER_MAX_DELTA_CAP and above the bed: the lowest
 * offset is at least LADDER_MIN_CLEARANCE − layerHeight (the spacing shrinks
 * if it must, to fit).
 */
export function widerOffsets(offsets: number[], needLower: boolean, needRaise: boolean, layerHeight = 0.2, frame = false): number[] {
  const n = offsets.length;
  const lo = offsets[0];
  const hi = offsets[n - 1];
  const floor = Math.max(-LADDER_MAX_DELTA_CAP, LADDER_MIN_CLEARANCE - layerHeight);
  // With the frame its second layer (at 2 × layerHeight) must clear the highest patch.
  const ceil = frame ? Math.min(LADDER_MAX_DELTA_CAP, layerHeight - FRAME_LAYER2_CLEARANCE) : LADDER_MAX_DELTA_CAP;
  // Never wider than new ladders allow (LADDER_MAX_OFFSET_GAP): a wider gap could not be read. Built in whole µm, so
  // every gap is exactly the step (council round 7: [−0.045, −0.02, 0.02, 0.046] widened to a 0.051 final gap,
  // which `offsetsProblem` refuses).
  const um = (v: number) => Math.round(v * 1000);
  // The clearance floor rounds UP and the frame ceiling DOWN in whole µm (council round 8: layer 0.2006 gave
  // −0.121 / +0.101, which the layout refuses).
  const floorU = Math.ceil(floor * 1000 - 1e-6);
  const ceilU = Math.floor(ceil * 1000 + 1e-6);
  const stepU = Math.max(0, Math.min(Math.floor((um(hi - lo) * 2) / (n - 1)), um(LADDER_MAX_OFFSET_GAP), Math.floor((ceilU - floorU) / (n - 1))));
  const center = needLower && !needRaise ? lo : needRaise && !needLower ? hi : (lo + hi) / 2;
  const start = Math.max(floorU, Math.min(ceilU - stepU * (n - 1), Math.round(um(center) - (stepU * (n - 1)) / 2)));
  return Array.from({ length: n }, (_, i) => {
    const v = (start + i * stepU) / 1000;
    return v === 0 ? 0 : v;
  });
}

/**
 * mm per uniform-sheet badness unit, from the ladder itself: in a confident
 * zone, a patch's true height error is (offset − local delta) and its
 * uniform-sheet score is −score (that classifier is signed > 0 = too close).
 */
export function ladderMmPerUnit(layout: LadderLayout, zones: ZoneResult[]): number | null {
  let num = 0;
  let den = 0;
  let n = 0;
  for (const z of zones) {
    if (z.status !== "ok" || z.confidence < 0.5) continue;
    const zone = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
    for (const s of z.patches) {
      const p = layout.patches.find((q) => q.name === s.name)!;
      const local = z.delta + z.gx * ((p.cell.x0 + p.cell.x1) / 2 - zone.cx) + z.gy * ((p.cell.y0 + p.cell.y1) / 2 - zone.cy);
      const err = s.offset - local; // > 0: nozzle too high
      // The uniform-sheet unit is the v1.0 brightness score (gap − ridge), not the texture reading;
      // only patches where it agrees in sign with the texture answer count.
      const u = s.missing ? 0 : s.gap - s.ridge;
      if (Math.abs(u) < 0.3 || Math.abs(err) < 0.01 || Math.sign(err) !== Math.sign(u)) continue;
      num += err * u;
      den += u * u;
      n++;
    }
  }
  if (n < 6 || den <= 0) return null;
  return round4(Math.min(0.1, Math.max(0.01, num / den)));
}

/** Text grid of zone deltas (front row at the bottom), with confidence and in-zone gradient. */
export function formatZoneGrid(layout: LadderLayout, zones: ZoneResult[]): string {
  const { zonesX, zonesY } = layout.params;
  const zoneSize = layout.patch * layout.params.offsets.length;
  const lines: string[] = [];
  for (let zy = zonesY - 1; zy >= 0; zy--) {
    const cells: string[] = [];
    for (let zx = 0; zx < zonesX; zx++) {
      const z = zones.find((q) => q.zx === zx && q.zy === zy)!;
      const mark = z.status === "out_of_range" ? (z.direction === "raise" ? ">" : "<") : z.status === "uncertain" ? "?" : z.edge ? "~" : " ";
      const sgn = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(3);
      const grad = z.gradientFitted ? `Δx${sgn(z.gx * zoneSize)} Δy${sgn(z.gy * zoneSize)}` : "flat";
      cells.push(`${mark}${sgn(z.delta)} (${z.confidence.toFixed(2)}) ${grad}`.padEnd(38));
    }
    lines.push(`${String(zy).padStart(2)} | ${cells.join(" ")}`);
  }
  lines.push(
    `     (row 0 = front, col 0 = left; delta at zone centre, + raises nozzle; (confidence); Δx/Δy = change across the ${zoneSize.toFixed(0)} mm zone; < > out of range, ~ at the ladder's end, ? uncertain)`,
  );
  return lines.join("\n");
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const round4 = (v: number) => Math.round(v * 10000) / 10000;
