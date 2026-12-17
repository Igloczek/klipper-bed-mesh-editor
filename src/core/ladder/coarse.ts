/**
 * Coarse Z test layout (pure): the first print of the staged calibration.
 *
 * Answers one question fast (~3 min) and fail-safe: how far off is the
 * printer's GLOBAL Z? A centred grid of independent single-layer patches, each printed
 * at its own Z offset over a wide range (default −0.30 … +0.20 mm in 0.05
 * steps), in the centre of the bed where the mesh error is smallest.
 *
 * Fail-safe design (a ladder print once turned to spaghetti when the nozzle
 * was far too high: high patches peeled and were dragged around):
 *   - patches are separate objects with gaps between them (no shared frame),
 *     so a patch that fails cannot tear the others off;
 *   - they print from the lowest offset (most squish, most likely to stick)
 *     to the highest: the 3MF lists them in that order and the slice uses
 *     OrcaSlicer's "As object list" intra-layer order; `prepareLadderGcode`
 *     checks it and lifts every travel between patches by a hop;
 *   - the four corner cells hold the four lowest offsets, so the block's
 *     outline (what the photo is registered on) survives a too-high nozzle;
 *   - the lowest-offset patch (front-left) misses its inner corner: the
 *     orientation fiducial.
 *
 * The range is asymmetric on purpose: a nozzle that is too low still prints
 * something that sticks, one that is too high is what destroys prints. To
 * test 0.30 mm lower without driving the nozzle into the bed, the default
 * layer is 0.4 mm thick (slice it with First layer height 0.4): the lowest
 * patch is then commanded at 0.10 mm. The "looks right" criterion is the same
 * at any layer height (gap = the layer the slicer planned), so the offset
 * that looks right is the global Z error.
 *
 * Coordinates are bed mm, x right, y to the BACK, origin front-left.
 */
import { offsetCode, type Rect } from "./layout";

export interface CoarseParams {
  bedX: number;
  bedY: number;
  /** Z offsets, mm (positive raises the nozzle). One patch each. */
  offsets: number[];
  /** Patch side, mm. */
  patchSize: number;
  /** Gap between patches, mm. */
  gap: number;
  /** Layer (= first layer) height the test is sliced with, mm. */
  layerHeight: number;
}

export interface CoarsePatch {
  name: string;
  /** Print order = rank of the offset (0 = lowest offset, printed first). */
  rank: number;
  offset: number;
  /** Grid column (0 = left) and row (0 = front). */
  col: number;
  row: number;
  /** Printed area's bounding box (the rank-0 patch misses its notch). */
  rect: Rect;
  /** The patch's cell: rect grown by half the gap (where the analysis looks for it). */
  cell: Rect;
}

export interface CoarseLayout {
  kind: "klipper-bed-mesh-coarse";
  version: 1;
  params: CoarseParams;
  cols: number;
  rows: number;
  /** Bounding box of all patches (the photo is registered on its corners). */
  block: Rect;
  /** Patches in print order (ascending offset). */
  patches: CoarsePatch[];
  /** Missing inner corner of the rank-0 patch (orientation fiducial). */
  notch: Rect;
  /** No binding frame (patches are independent). */
  frame: null;
}

export const COARSE_LAYOUT_VERSION = 1;
/** Largest |offset| of a coarse test, mm. */
export const COARSE_MAX_OFFSET = 0.3;
/** Commanded height of the lowest patch (layer + lowest offset) must be at least this, mm. */
export const COARSE_MIN_CLEARANCE = 0.08;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export const DEFAULT_COARSE: CoarseParams = {
  bedX: 220,
  bedY: 220,
  offsets: Array.from({ length: 11 }, (_, i) => r3(-0.3 + 0.05 * i)),
  patchSize: 18,
  gap: 5,
  layerHeight: 0.4,
};
const PARAM_KEYS = Object.keys(DEFAULT_COARSE) as (keyof CoarseParams)[];

export function coarseName(rank: number, offset: number) {
  return `C${String(rank).padStart(2, "0")}_${offsetCode(offset)}`;
}

const NAME_RE = /^C(\d{2})_([pm])(\d{2,3})$/;
export function parseCoarseName(name: string): { rank: number; offset: number } | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const mag = Number(`0.${m[3]}`);
  return { rank: Number(m[1]), offset: m[2] === "m" && mag !== 0 ? -mag : mag };
}

function validate(p: CoarseParams): CoarseParams {
  const num = (k: keyof CoarseParams, lo: number, hi: number) => {
    const v = p[k] as number;
    if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} must be a number in [${lo}, ${hi}] (got ${v})`);
  };
  num("bedX", 60, 2000);
  num("bedY", 60, 2000);
  num("patchSize", 8, 40);
  num("gap", 2, 20);
  num("layerHeight", 0.1, 0.6);
  if (!Array.isArray(p.offsets) || p.offsets.length < 4 || p.offsets.length > 16) throw new Error("offsets must list 4 to 16 values");
  for (const o of p.offsets) {
    if (typeof o !== "number" || !Number.isFinite(o)) throw new Error(`Offset ${o} is not a number`);
    if (Math.abs(o) > COARSE_MAX_OFFSET + 1e-9) throw new Error(`Offset ${o} exceeds ±${COARSE_MAX_OFFSET} mm`);
    if (Math.abs(o * 1000 - Math.round(o * 1000)) > 1e-6) throw new Error(`Offset ${o} must be a multiple of 0.001 mm`);
  }
  const offsets = [...p.offsets].map(r3).sort((a, b) => a - b);
  for (let i = 1; i < offsets.length; i++) if (offsets[i] === offsets[i - 1]) throw new Error(`Duplicate offset ${offsets[i]}`);
  if (p.layerHeight + offsets[0] < COARSE_MIN_CLEARANCE - 1e-9) {
    throw new Error(
      `layerHeight ${p.layerHeight} + lowest offset ${offsets[0]} = ${r3(p.layerHeight + offsets[0])} mm above the bed; at least ${COARSE_MIN_CLEARANCE} mm is required (use a thicker layer or a smaller negative offset)`,
    );
  }
  return { ...p, offsets };
}

/** Grid cells in assignment order: the four corners first, then a serpentine from the front row. */
function cellOrder(cols: number, rows: number): [number, number][] {
  const corners: [number, number][] = [
    [0, 0],
    [cols - 1, 0],
    [cols - 1, rows - 1],
    [0, rows - 1],
  ];
  const isCorner = (c: number, r: number) => corners.some(([a, b]) => a === c && b === r);
  const rest: [number, number][] = [];
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k < cols; k++) {
      const c = r % 2 === 0 ? k : cols - 1 - k;
      if (!isCorner(c, r)) rest.push([c, r]);
    }
  }
  return [...corners, ...rest];
}

export function generateCoarseLayout(input: Partial<CoarseParams> & Pick<CoarseParams, "bedX" | "bedY">): CoarseLayout {
  const merged = { ...DEFAULT_COARSE, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as Record<string, unknown>;
  const extra = Object.keys(merged).filter((k) => !PARAM_KEYS.includes(k as keyof CoarseParams));
  if (extra.length) throw new Error(`Unknown coarse test parameter(s): ${extra.join(", ")}`);
  const params = validate(merged as unknown as CoarseParams);
  const n = params.offsets.length;
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const { patchSize: ps, gap } = params;
  const w = cols * ps + (cols - 1) * gap;
  const h = rows * ps + (rows - 1) * gap;
  if (w > params.bedX - 10 || h > params.bedY - 10) throw new Error(`${cols}×${rows} patches of ${ps} mm do not fit the bed`);
  const x0 = r3((params.bedX - w) / 2);
  const y0 = r3((params.bedY - h) / 2);
  const order = cellOrder(cols, rows);
  const patches: CoarsePatch[] = params.offsets.map((offset, rank) => {
    const [col, row] = order[rank];
    const rect: Rect = { x0: r3(x0 + col * (ps + gap)), y0: r3(y0 + row * (ps + gap)), x1: r3(x0 + col * (ps + gap) + ps), y1: r3(y0 + row * (ps + gap) + ps) };
    const cell: Rect = { x0: r3(rect.x0 - gap / 2), y0: r3(rect.y0 - gap / 2), x1: r3(rect.x1 + gap / 2), y1: r3(rect.y1 + gap / 2) };
    return { name: coarseName(rank, offset), rank, offset, col, row, rect, cell };
  });
  // Rank 0 sits in the front-left corner; its inner (back-right) corner is left out.
  const p0 = patches[0].rect;
  const ns = r3(ps * 0.35);
  const notch: Rect = { x0: r3(p0.x1 - ns), y0: r3(p0.y1 - ns), x1: p0.x1, y1: p0.y1 };
  return {
    kind: "klipper-bed-mesh-coarse",
    version: COARSE_LAYOUT_VERSION,
    params,
    cols,
    rows,
    block: { x0, y0, x1: r3(x0 + w), y1: r3(y0 + h) },
    patches,
    notch,
    frame: null,
  };
}

/** The printed footprint of a patch as a union of rects (the rank-0 patch is an L). */
export function coarsePatchRects(layout: CoarseLayout, p: CoarsePatch): Rect[] {
  if (p.rank !== 0) return [p.rect];
  const n = layout.notch;
  return [
    { x0: p.rect.x0, y0: p.rect.y0, x1: p.rect.x1, y1: n.y0 },
    { x0: p.rect.x0, y0: n.y0, x1: n.x0, y1: p.rect.y1 },
  ];
}

export function isCoarseLayout(v: unknown): boolean {
  return !!v && typeof v === "object" && (v as { kind?: unknown }).kind === "klipper-bed-mesh-coarse";
}

/** Check that an untrusted JSON value is a coarse layout we generated. */
export function validateCoarseLayout(value: unknown): CoarseLayout {
  const l = (typeof value === "string" ? JSON.parse(value) : value) as CoarseLayout;
  if (!l || l.kind !== "klipper-bed-mesh-coarse") throw new Error("Not a coarse test layout");
  if (l.version !== COARSE_LAYOUT_VERSION) throw new Error(`Unsupported coarse layout version ${l.version}; regenerate it`);
  if (!l.params) throw new Error("Coarse layout is incomplete");
  const regenerated = generateCoarseLayout(l.params);
  if (JSON.stringify(sortKeys(regenerated)) !== JSON.stringify(sortKeys(l))) throw new Error("Coarse layout does not match its own params (edited?); regenerate it");
  return regenerated;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}
