/**
 * Ladder test layout (pure).
 *
 * The bed is split into zonesX × zonesY square zones. Each zone is one solid
 * square of N × N touching patches (N = number of offsets) arranged as a Latin
 * square: every offset appears exactly once in every row and every column of
 * the zone, so each offset is sampled across the whole zone and a linear tilt
 * of the bed cancels out in both axes. Every zone uses a different Latin square
 * (different row step and shift), so no offset always sits at the same
 * sub-position.
 *
 * Every patch is a separate named object so the G-code step can give it its
 * own Z offset: `L_z<zx>_<zy>_r<i>c<j>_<p|m><digits>`, where i is the row in
 * the zone (0 = front), j the column (0 = left), and the offset is
 * `±0.<digits>` mm (e.g. `L_z1_2_r3c0_p04` = zone column 1, row 2, patch row 3,
 * column 0, +0.04 mm).
 *
 * Binding frame (default on, `frame: false` turns it off): patches printed
 * at different offsets only bond edge to edge within one thin layer, so a
 * sheet of touching patches tends to break apart when peeled. The frame is
 * one more object, `L_frame`, printed at offset 0 and two layers high:
 *   - layer 1: an outer band around the whole sheet (also the photo border
 *     for corner detection) and narrow strips on every seam between patches;
 *     the patches are shrunk to sit between the strips, still touching them;
 *   - layer 2: the band again plus wider ribs centred on every seam (and on
 *     the band's inner edge), lying on the patches' edges and bonding them.
 * Every layer-2 rib stands on its own layer-1 strip, so the slicer prints it
 * as a normal (slightly overhanging) wall, not as a bridge over air.
 *
 * Fail-safe band (v1.5.1, `bandCut` > 0): the band is cut across its whole
 * width once per patch cell on each layer, the layer-1 cuts at 30% and the
 * layer-2 cuts at 70% of each cell (staggered like bricks). On the first real
 * 245 mm print the continuous band was 8 concentric 243 mm loops on layer 1;
 * they shrank, the band curled, and layer 2 dragged it off the bed. Cut, no
 * frame line runs much longer than a cell, every point of the outline still
 * has at least one layer (the photo outline is unchanged), and the layers
 * overlap at every cut, so the sheet still peels in one piece. `bandCut: 0`
 * gives the continuous band of v1.2–v1.5.0.
 *
 * Defaults (v1.3) are chosen for print time, measured on real OrcaSlicer
 * slices of a 245 mm bed: ~80 mm zones (3×3) of 4×4 patches (~20 mm), a
 * 0.4 mm strip (one first-layer line) and a 1.2 mm rib (two 0.6 mm lines, see
 * threemf.ts), so the rib still lies 0.4 mm on each patch edge. First-layer
 * infill on small patches is acceleration-bound, so fewer, larger patches
 * are what makes the ladder fast (v1.2: 400 patches, 88 min; v1.3: ~41 min).
 *
 * Coordinates are bed mm: x to the right, y to the BACK, origin at the
 * front-left corner of the bed (the slicer's plate coordinates).
 */

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface LadderParams {
  bedX: number;
  bedY: number;
  zonesX: number;
  zonesY: number;
  /** Z offsets in mm (positive raises the nozzle); N offsets -> N × N patches per zone. */
  offsets: number[];
  /** Patch side, mm; 0 = as large as fits (the block of zones is centred on the bed). */
  patchSize: number;
  layerHeight: number;
  /** Gap between zones, mm (0 = one solid sheet; patches inside a zone always touch). */
  gap: number;
  /** Distance from the bed edge, mm. */
  margin: number;
  /** Binding frame (outer band + seam strips + layer-2 ribs), printed at offset 0. */
  frame: boolean;
  /** Width of the outer band, mm. */
  band: number;
  /** Width of the layer-1 strips on the seams between patches, mm. */
  strip: number;
  /** Width of the layer-2 ribs centred on the seams, mm (wider than `strip`: the overhang bonds the patches). */
  rib: number;
  /**
   * Width of the cuts across the band, mm: one per patch cell on each layer, staggered between
   * the layers, so no band line is longer than about a cell. 0 = continuous band (v1.2–v1.5.0
   * layouts, which do not store the key).
   */
  bandCut: number;
}

export interface LadderPatch {
  name: string;
  /** Zone column (0 = left) and row (0 = front). */
  zx: number;
  zy: number;
  /** Patch row (0 = front) and column (0 = left) inside the zone. */
  i: number;
  j: number;
  /** Index into `offsets` (ascending). */
  k: number;
  offset: number;
  /** Printed area (layer 1; minus the frame strips and the fiducial notch). */
  rect: Rect;
  /** The patch's full cell in the zone grid (its centre is the patch position). */
  cell: Rect;
  /** Area clear of the frame on both layers (what the photo analysis may read). */
  clear: Rect;
}

export interface LadderFrame {
  name: typeof FRAME_NAME;
  /** Layer-1 footprint (outer band + seam strips), union of rects. */
  layer1: Rect[];
  /** Layer-2 footprint (outer band + ribs), union of rects; contains layer1 except at the band's layer-2 cuts. */
  layer2: Rect[];
  /** The cuts across the band (only with `bandCut` > 0): layer 1 and layer 2. */
  bandCuts?: { layer1: Rect[]; layer2: Rect[] };
  /** Total height (2 layers), mm. */
  height: number;
}

export interface LadderZone {
  zx: number;
  zy: number;
  rect: Rect;
  cx: number;
  cy: number;
  /** square[i][j] = offset index of the patch in row i (front = 0), column j. */
  square: number[][];
}

export interface LadderLayout {
  kind: "klipper-bed-mesh-ladder";
  version: 4;
  params: LadderParams;
  /** Patch side actually used, mm. */
  patch: number;
  /** Bounding box of the printed sheet (the outer band's outer edge with a frame). */
  sheet: Rect;
  /** Bounding box of the patches (the zones). */
  block: Rect;
  frame: LadderFrame | null;
  zones: LadderZone[];
  patches: LadderPatch[];
  /**
   * Orientation fiducial: the back part of the patch in row N-1, column 1 of
   * the front-left zone is left out, so this rectangle is empty. It lies inside
   * the sheet (the outline stays a full rectangle for corner detection) and no
   * rotation or mirror image maps it onto itself.
   */
  fiducial: Rect;
}

export const DEFAULT_LADDER: LadderParams = {
  bedX: 220,
  bedY: 220,
  zonesX: 3,
  zonesY: 3,
  offsets: [-0.06, -0.02, 0.02, 0.06],
  patchSize: 0,
  layerHeight: 0.2,
  gap: 0,
  // 5 mm (was 0.5): the band lay on the outermost 4 mm of the bed, outside the probed mesh.
  margin: 5,
  frame: true,
  // 6.5 mm (v1.5.3; was 3.5): on a 3.5 mm band every loop start lay within 1.75 mm of the
  // sheet's outer edge (102 primes on the real 245 mm slice); at 6.5 mm the band's loops start
  // on its inner face or its middle, at least 3 mm in (0 in the same slice, ~2.5 min longer).
  band: 6.5,
  strip: 0.4,
  rib: 1.2,
  bandCut: 0.8,
};

/** Where the band cuts sit along each cell (fraction from the cell's lower edge): layer 1, layer 2. */
export const BAND_CUT_AT = [0.3, 0.7] as const;

/** Name of the frame object in the 3MF and the G-code labels. */
export const FRAME_NAME = "L_frame";

/** Target zone size for `defaultZones`, mm (3×3 zones on a 220-280 mm bed). */
export const ZONE_TARGET_MM = 82;

/** Current layout format: zones in one centred block, optional binding frame (L_frame). */
export const LADDER_LAYOUT_VERSION = 4;
const PARAM_KEYS = Object.keys(DEFAULT_LADDER) as (keyof LadderParams)[];

/** Largest |offset| a ladder may use (also enforced again when injecting G-code). */
export const LADDER_MAX_OFFSET = 0.2;
/** New ladders need this many offsets (the texture reading cannot read two); older 2-offset layouts still validate. */
export const LADDER_MIN_OFFSETS = 3;
/**
 * New ladders keep adjacent offsets at most this far apart (mm). The smoothest-patch reading cannot tell where
 * between two offsets the answer lies when one side roughens much less than the other, and that error grows with
 * the gap (council round 5: a 0.12 gap read truth −0.01 as +0.085 at confidence 1); the analysis refuses an answer
 * inside a wider gap. The widest ladder the tool suggests (`widerOffsets`) uses it. 0.05 (v1.5.4 council round 6; was
 * 0.08): with one side 3–7× steeper (real v1.5.1: 2.5–5×) a 0.08 ladder read truth −0.025 as +0.058 at confidence 1
 * (the quarter-gap slack is 0.02 there); at 0.05 the slack is 0.0125, as on the default 0.04 ladder (0.01).
 */
export const LADDER_MAX_OFFSET_GAP = 0.05;

/** Why a new ladder's offsets are not allowed (too few, or a gap too wide), or null. */
export function offsetsProblem(offsets: number[]): string | null {
  if (offsets.length < LADDER_MIN_OFFSETS) return `offsets must list at least ${LADDER_MIN_OFFSETS} values: the analysis reads the smoothest offset against its neighbours, so a 2-offset ladder can never be read`;
  const s = [...offsets].sort((a, b) => a - b);
  for (let i = 1; i < s.length; i++)
    if (s[i] - s[i - 1] > LADDER_MAX_OFFSET_GAP + 1e-9)
      return `adjacent offsets must be at most ${LADDER_MAX_OFFSET_GAP} mm apart (${s[i - 1]} and ${s[i]} are ${Math.round((s[i] - s[i - 1]) * 1000) / 1000}): the reading cannot place the answer inside a wider gap`;
  return null;
}
/** Minimum nozzle height above the bed for the lowest patch (layer height + most negative offset), mm. */
export const LADDER_MIN_CLEARANCE = 0.08;
/** Smallest patch side the analyser can read reliably, mm. */
export const MIN_PATCH = 6;
/** With the frame: minimum clear interior of a patch (patch − rib), mm. */
export const MIN_FRAME_CLEAR = 7;
/** With the frame: the frame's layer 2 (nozzle at 2 × layerHeight) must stay this far above the highest patch, mm. */
export const FRAME_LAYER2_CLEARANCE = 0.1;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Offset (mm) -> name suffix: +0.04 -> "p04", -0.025 -> "m025", 0 -> "p00". */
export function offsetCode(o: number): string {
  const um = Math.round(Math.abs(o) * 1000);
  let digits = String(um).padStart(3, "0").replace(/0+$/, "");
  if (digits.length < 2) digits = digits.padEnd(2, "0");
  return (o < 0 ? "m" : "p") + digits;
}

export function patchName(zx: number, zy: number, i: number, j: number, offset: number): string {
  return `L_z${zx}_${zy}_r${i}c${j}_${offsetCode(offset)}`;
}

const NAME_RE = /^L_z(\d+)_(\d+)_r(\d+)c(\d+)_([pm])(\d{2,3})$/;

/** Decode a patch name, or null if it is not one. */
export function parsePatchName(name: string): { zx: number; zy: number; i: number; j: number; offset: number } | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const mag = Number(`0.${m[6]}`);
  return { zx: Number(m[1]), zy: Number(m[2]), i: Number(m[3]), j: Number(m[4]), offset: m[5] === "m" && mag !== 0 ? -mag : mag };
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

/**
 * Latin square for zone number `z`: L[i][j] = (r·i + j + s) mod n with r
 * coprime to n (so every column is a permutation too). r and s vary per zone.
 */
export function latinSquare(n: number, z: number): number[][] {
  const units = Array.from({ length: n }, (_, r) => r).filter((r) => r > 0 && gcd(r, n) === 1);
  const r = units[z % units.length];
  const s = (z * 2 + Math.floor(z / units.length)) % n;
  return Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (r * i + j + s) % n));
}

function isMicron(v: number) {
  return Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-6;
}

export function validateParams(p: LadderParams): LadderParams {
  const num = (k: keyof LadderParams, lo: number, hi: number, int = false) => {
    const v = p[k] as number;
    if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi || (int && !Number.isInteger(v))) {
      throw new Error(`${k} must be ${int ? "an integer" : "a number"} in [${lo}, ${hi}] (got ${v})`);
    }
  };
  num("bedX", 20, 2000);
  num("bedY", 20, 2000);
  // At least 2×2 zones: the fiducial then lies inside the sheet and off its
  // centre column, so no rotation or mirror image maps it onto itself.
  num("zonesX", 2, 12, true);
  num("zonesY", 2, 12, true);
  num("patchSize", 0, 200);
  num("layerHeight", 0.05, 0.6);
  num("gap", 0, 3);
  num("margin", 0, 50);
  if (typeof p.frame !== "boolean") throw new Error(`frame must be true or false (got ${p.frame})`);
  num("band", 3, 20);
  num("strip", 0.4, 5);
  num("rib", 0.8, 6);
  num("bandCut", 0, 2);
  if (p.bandCut > 0 && p.bandCut < 0.6) throw new Error(`bandCut must be 0 (continuous band) or at least 0.6 mm, so the slicer keeps the cut open (got ${p.bandCut})`);
  if (p.bandCut > 0 && p.bandCut > p.band - 1) throw new Error(`bandCut (${p.bandCut} mm) must be at least 1 mm narrower than band (${p.band} mm)`);
  // The analysis anchors the (periodic) lattice on the band: it samples the band from rib/2 + 0.3 mm
  // outside the block edge (past a rib that would sit there on a whole-cell error) to band − 0.3 mm.
  if (p.frame && p.band < p.rib / 2 + 1.5) throw new Error(`band must be at least rib/2 + 1.5 mm (${(p.rib / 2 + 1.5).toFixed(2)} mm with rib ${p.rib} mm)`);
  if (p.frame) {
    if (p.gap !== 0) throw new Error("gap must be 0 with the binding frame (the frame strips are the only space between zones)");
    if (p.rib < p.strip + 0.4 - 1e-9) throw new Error(`rib (${p.rib} mm) must be at least 0.4 mm wider than strip (${p.strip} mm), so it lies on the patches' edges`);
  }
  // The cuts are one layer thick: on a 3 mm band they let a whole-cell registration error pass the band check
  // (council, synthetic photos); 3.5 mm (the default) kept refusing it.
  if (p.frame && p.bandCut > 0 && p.band < 3.5) throw new Error(`with bandCut > 0 the band must be at least 3.5 mm (got ${p.band}); use bandCut: 0 for a narrower band`);

  if (!Array.isArray(p.offsets) || p.offsets.length < 2 || p.offsets.length > 9) {
    throw new Error("offsets must list 2 to 9 values (N offsets -> N×N patches per zone)");
  }
  for (const o of p.offsets) {
    if (typeof o !== "number" || !Number.isFinite(o)) throw new Error(`Offset ${o} is not a number`);
    if (Math.abs(o) > LADDER_MAX_OFFSET + 1e-9) throw new Error(`Offset ${o} exceeds ±${LADDER_MAX_OFFSET} mm`);
    if (!isMicron(o)) throw new Error(`Offset ${o} must be a multiple of 0.001 mm`);
  }
  const offsets = [...p.offsets].map(r3).sort((a, b) => a - b);
  if (p.layerHeight + offsets[0] < LADDER_MIN_CLEARANCE - 1e-9) {
    throw new Error(
      `layerHeight ${p.layerHeight} + lowest offset ${offsets[0]} leaves ${r3(p.layerHeight + offsets[0])} mm above the bed; at least ${LADDER_MIN_CLEARANCE} mm is required`,
    );
  }
  for (let i = 1; i < offsets.length; i++) {
    if (offsets[i] === offsets[i - 1]) throw new Error(`Duplicate offset ${offsets[i]}`);
  }
  if (p.frame && offsets[offsets.length - 1] > p.layerHeight - FRAME_LAYER2_CLEARANCE + 1e-9) {
    throw new Error(
      `With the frame, the highest offset (${offsets[offsets.length - 1]}) must be at most layerHeight - ${FRAME_LAYER2_CLEARANCE} = ${r3(p.layerHeight - FRAME_LAYER2_CLEARANCE)} mm, so the frame's second layer clears every patch; use smaller offsets, a larger layer height or frame: false`,
    );
  }
  return { ...p, offsets };
}

export function generateLayout(input: Partial<LadderParams> & Pick<LadderParams, "bedX" | "bedY">): LadderLayout {
  const merged = { ...DEFAULT_LADDER, ...stripUndef(input) } as Record<string, unknown>;
  const extra = Object.keys(merged).filter((k) => !PARAM_KEYS.includes(k as keyof LadderParams));
  if (extra.length) throw new Error(`Unknown ladder parameter(s): ${extra.join(", ")}`);
  const params = validateParams(merged as unknown as LadderParams);
  const { bedX, bedY, zonesX, zonesY, offsets, gap, margin } = params;
  const n = offsets.length;
  const band = params.frame ? params.band : 0;
  const sheetW = bedX - 2 * margin - 2 * band;
  const sheetH = bedY - 2 * margin - 2 * band;
  const fitX = (sheetW - (zonesX - 1) * gap) / zonesX / n;
  const fitY = (sheetH - (zonesY - 1) * gap) / zonesY / n;
  const patch = params.patchSize > 0 ? params.patchSize : Math.floor(Math.min(fitX, fitY) * 100) / 100;
  if (patch > Math.min(fitX, fitY) + 1e-9) {
    throw new Error(`${zonesX}×${zonesY} zones of ${n}×${n} patches of ${patch} mm do not fit the bed with ${gap} mm gaps (max patch ${Math.min(fitX, fitY).toFixed(2)} mm)`);
  }
  if (patch < MIN_PATCH) throw new Error(`Patches would be ${patch.toFixed(2)} mm; use fewer zones/offsets (min ${MIN_PATCH} mm)`);
  if (params.frame && patch - params.rib < MIN_FRAME_CLEAR - 1e-9) {
    throw new Error(`Patches of ${patch} mm leave only ${r3(patch - params.rib)} mm clear of ${params.rib} mm ribs (min ${MIN_FRAME_CLEAR} mm); use fewer zones/offsets, narrower ribs, a smaller margin (now ${margin} mm), or frame: false`);
  }
  // Each band cut must stay clear of the ribs/strips at the cell's seams (30% / 70% of the cell), or the
  // frame mesh is not closed and band pieces become slivers.
  if (params.frame && params.bandCut > 0 && 0.3 * patch - params.bandCut / 2 < params.rib / 2 + 0.3 - 1e-9) {
    throw new Error(`Band cuts of ${params.bandCut} mm at 30%/70% of ${patch} mm cells come within 0.3 mm of the ${params.rib} mm ribs; use larger patches, a narrower bandCut or rib, or bandCut: 0`);
  }
  const zoneSize = patch * n;
  // One block of zones, `gap` apart (0 by default: the ladder is one solid
  // sheet), centred on the bed. On a non-square bed the spare room goes to the
  // margins, never between zones, so the sheet stays one piece.
  const stepX = zoneSize + gap;
  const stepY = zoneSize + gap;
  const x0 = (bedX - (zonesX * zoneSize + (zonesX - 1) * gap)) / 2;
  const y0 = (bedY - (zonesY * zoneSize + (zonesY - 1) * gap)) / 2;
  const notch = r3(Math.max(4, patch * 0.4));
  const zones: LadderZone[] = [];
  const patches: LadderPatch[] = [];
  let fiducial: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 };
  for (let zy = 0; zy < zonesY; zy++) {
    for (let zx = 0; zx < zonesX; zx++) {
      const zr: Rect = {
        x0: r3(x0 + zx * stepX),
        y0: r3(y0 + zy * stepY),
        x1: r3(x0 + zx * stepX + zoneSize),
        y1: r3(y0 + zy * stepY + zoneSize),
      };
      const square = latinSquare(n, zy * zonesX + zx);
      zones.push({ zx, zy, rect: zr, cx: r3((zr.x0 + zr.x1) / 2), cy: r3((zr.y0 + zr.y1) / 2), square });
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const k = square[i][j];
          const cell: Rect = {
            x0: r3(zr.x0 + j * patch),
            y0: r3(zr.y0 + i * patch),
            x1: j === n - 1 ? zr.x1 : r3(zr.x0 + (j + 1) * patch),
            y1: i === n - 1 ? zr.y1 : r3(zr.y0 + (i + 1) * patch),
          };
          // With a frame, interior sides give way to the seam strips (layer 1)
          // and lie under the ribs (layer 2); outer sides touch the band,
          // whose layer-2 part also reaches over them.
          const s1 = params.frame ? params.strip / 2 : 0;
          const s2 = params.frame ? params.rib / 2 : 0;
          const inset = (v: number, side: number, d: number) => r3(v + side * d);
          const left = zx === 0 && j === 0;
          const right = zx === zonesX - 1 && j === n - 1;
          const front = zy === 0 && i === 0;
          const back = zy === zonesY - 1 && i === n - 1;
          const rect: Rect = {
            x0: inset(cell.x0, 1, left ? 0 : s1),
            y0: inset(cell.y0, 1, front ? 0 : s1),
            x1: inset(cell.x1, -1, right ? 0 : s1),
            y1: inset(cell.y1, -1, back ? 0 : s1),
          };
          const clear: Rect = { x0: inset(cell.x0, 1, s2), y0: inset(cell.y0, 1, s2), x1: inset(cell.x1, -1, s2), y1: inset(cell.y1, -1, s2) };
          if (zx === 0 && zy === 0 && i === n - 1 && j === 1) {
            fiducial = { x0: rect.x0, y0: r3(rect.y1 - notch), x1: rect.x1, y1: rect.y1 };
            rect.y1 = fiducial.y0;
            clear.y1 = Math.min(clear.y1, fiducial.y0);
          }
          patches.push({ name: patchName(zx, zy, i, j, offsets[k]), zx, zy, i, j, k, offset: offsets[k], rect, cell, clear });
        }
      }
    }
  }
  const block: Rect = {
    x0: Math.min(...zones.map((z) => z.rect.x0)),
    y0: Math.min(...zones.map((z) => z.rect.y0)),
    x1: Math.max(...zones.map((z) => z.rect.x1)),
    y1: Math.max(...zones.map((z) => z.rect.y1)),
  };
  const sheet: Rect = params.frame
    ? { x0: r3(block.x0 - band), y0: r3(block.y0 - band), x1: r3(block.x1 + band), y1: r3(block.y1 + band) }
    : { ...block };
  const frame = params.frame ? frameGeometry(params, block, sheet, patches) : null;
  return { kind: "klipper-bed-mesh-ladder", version: LADDER_LAYOUT_VERSION, params, patch, sheet, block, frame, zones, patches, fiducial };
}

/** Frame footprints: outer band (both layers), strips (layer 1) and ribs (layer 2) on every seam. */
function frameGeometry(params: LadderParams, block: Rect, sheet: Rect, patches: LadderPatch[]): LadderFrame {
  const ring = (inner: Rect): Rect[] => [
    { x0: sheet.x0, y0: sheet.y0, x1: sheet.x1, y1: inner.y0 }, // front
    { x0: sheet.x0, y0: inner.y1, x1: sheet.x1, y1: sheet.y1 }, // back
    { x0: sheet.x0, y0: inner.y0, x1: inner.x0, y1: inner.y1 }, // left
    { x0: inner.x1, y0: inner.y0, x1: sheet.x1, y1: inner.y1 }, // right
  ];
  const seams = (w: number): Rect[] => {
    const out: Rect[] = [];
    // Seams exactly where the patch cells meet.
    const xs = [...new Set(patches.map((p) => p.cell.x0))].filter((x) => x > block.x0).sort((a, b) => a - b);
    const ys = [...new Set(patches.map((p) => p.cell.y0))].filter((y) => y > block.y0).sort((a, b) => a - b);
    for (const x of xs) out.push({ x0: r3(x - w / 2), y0: block.y0, x1: r3(x + w / 2), y1: block.y1 });
    for (const y of ys) out.push({ x0: block.x0, y0: r3(y - w / 2), x1: block.x1, y1: r3(y + w / 2) });
    return out;
  };
  const h2 = r3(params.rib / 2);
  const inner2: Rect = { x0: r3(block.x0 + h2), y0: r3(block.y0 + h2), x1: r3(block.x1 - h2), y1: r3(block.y1 - h2) };
  if (!(params.bandCut > 0)) {
    return {
      name: FRAME_NAME,
      layer1: [...ring(block), ...seams(params.strip)],
      layer2: [...ring(inner2), ...seams(params.rib)],
      height: r3(2 * params.layerHeight),
    };
  }
  // Cell boundaries along each axis (block edges + seams); one cut per cell and layer.
  const bx = [...new Set([block.x0, ...patches.map((p) => p.cell.x0), block.x1])].sort((a, b) => a - b);
  const by = [...new Set([block.y0, ...patches.map((p) => p.cell.y0), block.y1])].sort((a, b) => a - b);
  const cutsAt = (bounds: number[], f: number): [number, number][] =>
    bounds.slice(1).map((hi, i) => {
      const c = bounds[i] + f * (hi - bounds[i]);
      return [r3(c - params.bandCut / 2), r3(c + params.bandCut / 2)];
    });
  /** The ring around `inner`, cut across at the given positions along x (front/back) and y (left/right). */
  const cutRing = (inner: Rect, f: number) => {
    const cx = cutsAt(bx, f);
    const cy = cutsAt(by, f);
    const [front, back, left, right] = ring(inner);
    const splitX = (r: Rect) => split(r.x0, r.x1, cx).map(([a, b]) => ({ ...r, x0: a, x1: b }));
    const splitY = (r: Rect) => split(r.y0, r.y1, cy).map(([a, b]) => ({ ...r, y0: a, y1: b }));
    const cuts: Rect[] = [
      ...cx.flatMap(([a, b]) => [
        { x0: a, y0: front.y0, x1: b, y1: front.y1 },
        { x0: a, y0: back.y0, x1: b, y1: back.y1 },
      ]),
      ...cy.flatMap(([a, b]) => [
        { x0: left.x0, y0: a, x1: left.x1, y1: b },
        { x0: right.x0, y0: a, x1: right.x1, y1: b },
      ]),
    ];
    return { pieces: [...splitX(front), ...splitX(back), ...splitY(left), ...splitY(right)], cuts };
  };
  const l1 = cutRing(block, BAND_CUT_AT[0]);
  const l2 = cutRing(inner2, BAND_CUT_AT[1]);
  return {
    name: FRAME_NAME,
    layer1: [...l1.pieces, ...seams(params.strip)],
    layer2: [...l2.pieces, ...seams(params.rib)],
    height: r3(2 * params.layerHeight),
    bandCuts: { layer1: l1.cuts, layer2: l2.cuts },
  };
}

/** [lo, hi] minus the (sorted, disjoint) cuts. */
function split(lo: number, hi: number, cuts: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let a = lo;
  for (const [c0, c1] of cuts) {
    if (c1 <= a || c0 >= hi) continue;
    if (c0 > a) out.push([a, c0]);
    a = Math.max(a, c1);
  }
  if (a < hi) out.push([a, hi]);
  return out;
}

/**
 * Zone counts that suit the bed's shape (~80 mm zones, 2..12 per axis), so a
 * non-square bed is covered instead of leaving wide margins. Larger zones mean
 * fewer, larger patches: first-layer infill on short lines is
 * acceleration-bound, so this is what keeps the print short.
 */
export function defaultZones(bedX: number, bedY: number, params: Partial<LadderParams> = {}): { zonesX: number; zonesY: number } {
  const z = (v: number) => Math.max(2, Math.min(12, Math.round(v / ZONE_TARGET_MM)));
  let zonesX = z(bedX);
  let zonesY = z(bedY);
  // About 80 mm per zone, but fewer zones when the patches would not fit.
  for (;;) {
    try {
      generateLayout({ ...params, bedX, bedY, zonesX, zonesY });
      return { zonesX, zonesY };
    } catch {
      if (zonesX <= 2 && zonesY <= 2) return { zonesX: 2, zonesY: 2 };
      // Drop a zone on the axis with the smaller zones.
      if (zonesY <= 2 || (zonesX > 2 && bedX / zonesX <= bedY / zonesY)) zonesX--;
      else zonesY--;
    }
  }
}

/** Check that an untrusted JSON value is a ladder layout we generated (shape + self-consistency). */
export function validateLayout(value: unknown): LadderLayout {
  const l = (typeof value === "string" ? JSON.parse(value) : value) as LadderLayout;
  if (!l || l.kind !== "klipper-bed-mesh-ladder") throw new Error("Not a ladder layout");
  if (l.version !== LADDER_LAYOUT_VERSION) throw new Error(`Unsupported ladder layout version ${l.version}; regenerate it with generate_ladder_test`);
  if (!l.params || !Array.isArray(l.patches) || !Array.isArray(l.zones)) throw new Error("Ladder layout is incomplete");
  // Layouts from before v1.5.1 do not store bandCut: theirs was a continuous band.
  const legacy = !("bandCut" in l.params);
  const regenerated = generateLayout(legacy ? { ...l.params, bandCut: 0 } : l.params);
  const compared = legacy ? { ...regenerated, params: Object.fromEntries(Object.entries(regenerated.params).filter(([k]) => k !== "bandCut")) } : regenerated;
  if (stableJson(compared) !== stableJson(l)) {
    throw new Error("Ladder layout does not match its own params (edited or from another version); regenerate it");
  }
  return regenerated;
}

/** JSON with object keys sorted, so key order does not matter when comparing. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function stripUndef<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
