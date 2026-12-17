/**
 * Coarse Z test layout (pure): the first print of the staged calibration.
 *
 * Answers one question fast (~3 min) and fail-safe: how far off is the
 * printer's GLOBAL Z? A centred grid of single-layer patches, each printed
 * at its own Z offset over a wide range (default −0.20 … +0.20 mm in 0.05
 * steps), in the centre of the bed where the mesh error is smallest.
 *
 * Fail-safe design (a ladder print once turned to spaghetti when the nozzle
 * was far too high: high patches peeled and were dragged around):
 *   - patches are separate objects with gaps between them (no shared frame);
 *   - version 2 links them into one peelable sheet:
 *     neighbouring patches get one tab, owned by the HIGHER (later printed)
 *     patch, that crosses the gap and overlaps the lower neighbour's edge by
 *     `LINK_OVERLAP`. The tab lands on top of the lower patch (its nozzle is
 *     higher by the offset difference, LINK_MIN_STEP … layer − LINK_MIN_CONTACT,
 *     so it neither ploughs through that plastic nor misses it), never below
 *     printed plastic. While the higher patch prints, its tab bonds to the lower
 *     one, so a higher patch dragged off can pull at a neighbour's edge: the
 *     ascending order and travel lifts, not the gaps, are the fail-safe;
 *   - they print from the lowest offset (most squish, most likely to stick)
 *     to the highest: the 3MF lists them in that order and the slice uses
 *     OrcaSlicer's "As object list" intra-layer order; `prepareLadderGcode`
 *     checks it and lifts every travel between patches by a hop;
 *   - the four corner cells hold the four lowest offsets, so the block's
 *     outline (what the photo is registered on) survives a too-high nozzle;
 *   - the lowest-offset patch (front-left) misses its inner corner: the
 *     orientation fiducial.
 *
 * Layer height: the lowest patch is commanded at layer + lowest offset, which
 * must stay ≥ COARSE_MIN_CLEARANCE. v1 used 0.4 mm (−0.30 … +0.20); on the
 * first real print (nozzle ~0.12 mm too high) every patch up to +0.15 still
 * stuck, i.e. 0.27 mm too high on a 0.4 mm layer: a thick layer forgives too
 * much. v2 uses 0.3 mm (−0.20 … +0.20, slice with First layer height 0.3):
 * ±0.05 mm is a 17% change of the layer instead of 12%, and −0.20 is still
 * commanded 0.10 mm above the bed. The "looks right" criterion is the same at
 * any layer height (gap = the layer the slicer planned), so the offset that
 * looks right is the global Z error; a result at the range's end says "at
 * least" and asks for a second coarse test with shifted offsets.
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
  /** Tabs linking neighbouring patches into one peelable sheet (layout version 2). */
  links: boolean;
}

/** A tab joining two neighbouring patches; part of the higher (later printed) patch's object. */
export interface CoarseLink {
  /** The patch whose object includes the tab (the higher offset). */
  owner: string;
  /** The lower neighbour it overlaps. */
  onto: string;
  rect: Rect;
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
  /** 1: v1.4.0 (loose patches, no `links`); 2: linked patches. */
  version: 1 | 2;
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
  /** Tabs between neighbouring patches (empty without `links`). */
  links: CoarseLink[];
}

export const COARSE_LAYOUT_VERSION = 2;
/** Tab width (mm, at most a quarter of the patch) and how far it reaches onto the lower neighbour. */
export const LINK_WIDTH = 4;
export const LINK_OVERLAP = 0.8;
/**
 * A tab is laid only between neighbours whose offsets differ by at least LINK_MIN_STEP (closer, the tab's
 * nozzle would plough through the lower patch's plastic) and by at most the layer height minus
 * LINK_MIN_CONTACT (higher, the tab would not reach the lower patch's top and could not bond).
 */
export const LINK_MIN_STEP = 0.03;
export const LINK_MIN_CONTACT = 0.1;
/** Largest |offset| of a coarse test, mm. */
export const COARSE_MAX_OFFSET = 0.3;
/** Commanded height of the lowest patch (layer + lowest offset) must be at least this, mm. */
export const COARSE_MIN_CLEARANCE = 0.08;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export const DEFAULT_COARSE: CoarseParams = {
  bedX: 220,
  bedY: 220,
  offsets: Array.from({ length: 9 }, (_, i) => r3(-0.2 + 0.05 * i)),
  patchSize: 18,
  gap: 5,
  layerHeight: 0.3,
  links: true,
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
  if (typeof p.links !== "boolean") throw new Error("links must be true or false");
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
  const links: CoarseLink[] = [];
  if (params.links) {
    const tw = Math.min(LINK_WIDTH, ps / 4); // < 0.15 × patch from the edge's middle: clear of the notch
    for (const a of patches)
      for (const b of patches) {
        if (b.offset <= a.offset) continue; // b is the higher one: it owns the tab
        const dc = b.col - a.col;
        const dr = b.row - a.row;
        if (Math.abs(dc) + Math.abs(dr) !== 1) continue;
        const rise = r3(b.offset - a.offset);
        if (rise < LINK_MIN_STEP - 1e-9 || rise > params.layerHeight - LINK_MIN_CONTACT + 1e-9) continue;
        let rect: Rect;
        if (dr === 0) {
          const cy = (a.rect.y0 + a.rect.y1) / 2;
          rect = dc > 0 ? { x0: a.rect.x1 - LINK_OVERLAP, x1: b.rect.x0, y0: cy - tw / 2, y1: cy + tw / 2 } : { x0: b.rect.x1, x1: a.rect.x0 + LINK_OVERLAP, y0: cy - tw / 2, y1: cy + tw / 2 };
        } else {
          const cx = (a.rect.x0 + a.rect.x1) / 2;
          rect = dr > 0 ? { y0: a.rect.y1 - LINK_OVERLAP, y1: b.rect.y0, x0: cx - tw / 2, x1: cx + tw / 2 } : { y0: b.rect.y1, y1: a.rect.y0 + LINK_OVERLAP, x0: cx - tw / 2, x1: cx + tw / 2 };
        }
        links.push({ owner: b.name, onto: a.name, rect: { x0: r3(rect.x0), y0: r3(rect.y0), x1: r3(rect.x1), y1: r3(rect.y1) } });
      }
  }
  if (params.links) {
    // Every patch must hang in the one sheet: list the pieces it would fall into.
    const piece = new Map(patches.map((p, i) => [p.name, i]));
    for (let grew = true; grew; ) {
      grew = false;
      for (const l of links) {
        const a = piece.get(l.owner)!;
        const b = piece.get(l.onto)!;
        if (a !== b) {
          const lo = Math.min(a, b);
          for (const [k, v] of piece) if (v === a || v === b) piece.set(k, lo);
          grew = true;
        }
      }
    }
    const groups = new Map<number, string[]>();
    for (const p of patches) groups.set(piece.get(p.name)!, [...(groups.get(piece.get(p.name)!) ?? []), p.name]);
    if (groups.size > 1)
      throw new Error(
        `The patches cannot be linked into one sheet: it would fall into ${groups.size} pieces (${[...groups.values()].map((g) => `[${g.join(", ")}]`).join(" ")}); neighbouring offsets must differ by ${LINK_MIN_STEP}…${r3(params.layerHeight - LINK_MIN_CONTACT)} mm (layer ${params.layerHeight} − ${LINK_MIN_CONTACT}). Spread the offsets differently, use a thicker layer, or links: false (loose patches: photograph them on the bed only)`,
      );
  }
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
    links,
  };
}

/** The patch body without its tabs, as a union of rects (the rank-0 patch is an L). */
export function coarseBodyRects(layout: CoarseLayout, p: CoarsePatch): Rect[] {
  if (p.rank !== 0) return [p.rect];
  const n = layout.notch;
  return [
    { x0: p.rect.x0, y0: p.rect.y0, x1: p.rect.x1, y1: n.y0 },
    { x0: p.rect.x0, y0: n.y0, x1: n.x0, y1: p.rect.y1 },
  ];
}

/** The printed footprint of a patch's object: its body plus the tabs it owns. */
export function coarsePatchRects(layout: CoarseLayout, p: CoarsePatch): Rect[] {
  return [...coarseBodyRects(layout, p), ...(layout.links ?? []).filter((l) => l.owner === p.name).map((l) => l.rect)];
}

export function isCoarseLayout(v: unknown): boolean {
  return !!v && typeof v === "object" && (v as { kind?: unknown }).kind === "klipper-bed-mesh-coarse";
}

/** Check that an untrusted JSON value is a coarse layout we generated. */
export function validateCoarseLayout(value: unknown): CoarseLayout {
  const l = (typeof value === "string" ? JSON.parse(value) : value) as CoarseLayout;
  if (!l || l.kind !== "klipper-bed-mesh-coarse") throw new Error("Not a coarse test layout");
  if (l.version !== 1 && l.version !== COARSE_LAYOUT_VERSION) throw new Error(`Unsupported coarse layout version ${l.version}; regenerate it`);
  if (!l.params) throw new Error("Coarse layout is incomplete");
  if (l.version === 1) {
    // v1.4.0 layouts: loose patches (no links), compared in their own shape.
    if (Object.prototype.hasOwnProperty.call(l.params, "links") || Object.prototype.hasOwnProperty.call(l, "links")) throw new Error("Coarse layout does not match its own params (edited?); regenerate it");
    const v2 = generateCoarseLayout({ ...l.params, links: false });
    const { links: _l, ...params } = v2.params;
    const { links: _k, ...rest } = v2;
    const v1 = { ...rest, version: 1, params };
    if (JSON.stringify(sortKeys(v1)) !== JSON.stringify(sortKeys(l))) throw new Error("Coarse layout does not match its own params (edited?); regenerate it");
    return { ...v2, version: 1 };
  }
  const regenerated = generateCoarseLayout(l.params);
  if (JSON.stringify(sortKeys(regenerated)) !== JSON.stringify(sortKeys(l))) throw new Error("Coarse layout does not match its own params (edited?); regenerate it");
  return regenerated;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}
