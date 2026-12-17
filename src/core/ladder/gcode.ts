/**
 * Inject per-patch Z offsets into sliced ladder G-code (pure, no I/O).
 *
 * The slicer labels every object: Klipper `EXCLUDE_OBJECT_START NAME=…` /
 * `EXCLUDE_OBJECT_END` (OrcaSlicer "Exclude objects"), or Orca's comment
 * markers `; printing object <name> id:N copy M` / `; stop printing object …`
 * (OrcaSlicer "Label objects", the fallback). All Z changes are relative
 * `SET_GCODE_OFFSET Z_ADJUST=<delta> MOVE=1`, so a base offset set by the user
 * or a macro is preserved.
 *
 * Every line is classified:
 *   - extrusion: a G0-G3 that moves in X/Y (or I/J) while E increases (M82/M83,
 *     G91/G90 and G92 E are tracked);
 *   - travel: a G0-G3 that moves in X/Y without extruding (this includes wipes);
 *   - quiet: comments, labels, retract/unretract, Z-only moves (z-hop),
 *     feed-rate-only moves and a whitelist of commands that do not move the
 *     nozzle (fan, firmware retraction, accel/velocity, pressure advance, …);
 *   - other: anything else (macros, homing, the end G-code…).
 *
 * Height plan ("constraints" are extrusions and other commands):
 *   - an extrusion inside a patch runs at the patch's offset, every other
 *     extrusion at 0 (the base);
 *   - an other command runs at 0 before the first patch and at the lift after
 *     it (it may follow a patch with no travel in between, so the change to it
 *     happens in place, and going to the lift only ever moves the nozzle up);
 *   - travel inside one patch (between two of its own extrusions) stays at the
 *     patch's offset, and so does the slicer's wipe right after an extrusion
 *     (`;WIPE_START` … `;WIPE_END`), which runs over what was just printed;
 *   - any other travel, once a patch has been printed, runs at the lift =
 *     max(0, largest offset), so the nozzle never drags through a patch printed
 *     higher than the base: e.g. patch → brim ear → patch is lift, 0 (brim), lift;
 *   - the change to the next constraint's height is made after the last travel
 *     to it, so the nozzle is lowered only above where it will print.
 *
 * The cumulative Z_ADJUST is exactly 0 at the end: before the end G-code (or
 * at the end of the file if a later absolute Z move would go below the
 * highest patch Z + lift) the nozzle is lifted in place (upward only), then
 * reset without MOVE=1, so it stays at the lift until the next absolute Z move. A header
 * comment says what to do if the print is cancelled (the offset in effect
 * stays active in Klipper). Every inserted line ends
 * with LADDER_TAG; removing those lines must give back the input byte for byte,
 * and a second line-by-line pass over the output (sharing only the line classifier) re-checks every extrusion, other
 * command and travel before the result is returned.
 */
import { COARSE_MAX_OFFSET, parseCoarseName, type CoarseLayout } from "./coarse";
import { FRAME_NAME, LADDER_MAX_OFFSET, LADDER_MIN_CLEARANCE, parsePatchName, type LadderLayout } from "./layout";

export const LADDER_TAG = "; klipper-bed-mesh ladder";

/** A layout whose objects get per-object Z offsets: the fine ladder or the coarse Z test. */
export type OffsetLayout = LadderLayout | CoarseLayout;

/** Default extra travel height (mm above the highest offset) in fail-safe mode. */
export const FAIL_SAFE_HOP = 1;
/** Largest travel hop accepted, mm. */
export const MAX_HOP = 3;

export interface PrepareOptions {
  /**
   * Fail-safe mode (always on for the coarse test): every travel between
   * objects runs `hop` mm above the highest offset (so a patch that peeled and
   * curled up is not caught and dragged), and the patches must be printed in
   * ascending order of offset (OrcaSlicer: Others > Intra-layer order = "As
   * object list"; the generated 3MF lists the objects in that order), so the
   * patches most likely to stick come first and a late failure cannot destroy
   * earlier data.
   */
  failSafe?: boolean;
  /** Extra travel height in fail-safe mode, mm (default FAIL_SAFE_HOP). */
  hop?: number;
}

/** Largest |offset| a layout may use. */
function maxOffsetOf(layout: OffsetLayout) {
  return layout.kind === "klipper-bed-mesh-coarse" ? COARSE_MAX_OFFSET : LADDER_MAX_OFFSET;
}

export type LabelFormat = "exclude_object" | "comment";

export interface PreparedObject {
  name: string;
  offset: number;
  /** How many labelled segments (one per layer) got the offset. */
  segments: number;
}

export interface PrepareResult {
  gcode: string;
  format: LabelFormat;
  objects: PreparedObject[];
  /** Number of SET_GCODE_OFFSET lines inserted (apply + lift + reset). */
  inserted: number;
  /** Travel height between patches above the base, mm. */
  lift: number;
  /** Largest |cumulative Z_ADJUST| reached, mm. */
  maxAbsOffset: number;
  /** First-layer Z found in the G-code (mm), used for the bed-clearance check. */
  firstLayerZ: number | null;
  /** True when the offset is back to 0 before the end G-code (else the reset is the file's last line). */
  resetBeforeEndGcode: boolean;
  /** Labelled segments of the binding frame (L_frame) found, printed at offset 0 (0: the layout has no frame). */
  frameSegments: number;
  /** Fail-safe mode: travel hop and ascending print order checked. */
  failSafe: boolean;
  /** Extra travel height above the highest offset, mm (0 unless fail-safe). */
  hop: number;
  /** Patch names in the order they are first printed. */
  printOrder: string[];
}

const EXCL_START = /^\s*EXCLUDE_OBJECT_START\s+NAME=(?:"([^"]*)"|'([^']*)'|(\S+))/i;
const EXCL_END = /^\s*EXCLUDE_OBJECT_END\b/i;
const CMT_START = /^;\s*printing object (\S+)(?: id:(\d+))?(?: copy (\d+))?\s*$/;
const CMT_END = /^;\s*stop printing object (\S+)(?: id:\d+)?(?: copy \d+)?\s*$/;
const WIPE_START = /^;\s*WIPE_START\b/;
const WIPE_END = /^;\s*WIPE_END\b/;

function stripComment(line: string) {
  const i = line.indexOf(";");
  return (i >= 0 ? line.slice(0, i) : line).trim();
}

interface Cmd {
  /** e.g. "G1", "M106", "SET_VELOCITY_LIMIT"; "" for an empty/comment line. */
  code: string;
  params: Map<string, number>;
}

/** Parses "G1 X1 Y2 E.5", compact "G1X1Y2E.5" and extended commands (params not parsed). */
function parseCmd(line: string): Cmd {
  const c = stripComment(line).toUpperCase();
  const params = new Map<string, number>();
  if (!c) return { code: "", params };
  const m = /^([GM])\s*(\d+(?:\.\d+)?)/.exec(c);
  if (!m) return { code: c.split(/\s+/)[0], params };
  const code = m[1] + String(Number(m[2]));
  const re = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;
  const rest = c.slice(m[0].length);
  let t: RegExpExecArray | null;
  while ((t = re.exec(rest))) params.set(t[1], Number(t[2]));
  return { code, params };
}

/** Commands that do not move the nozzle in X/Y/Z. */
const QUIET_CODES = new Set([
  "G4", "G10", "G11", "G21", "G90", "G91",
  "M73", "M82", "M83", "M104", "M106", "M107", "M117", "M118", "M140", "M204", "M205", "M220", "M221", "M400", "M486", "M900",
  "SET_VELOCITY_LIMIT", "SET_PRESSURE_ADVANCE", "SET_FAN_SPEED", "EXCLUDE_OBJECT_DEFINE", "EXCLUDE_OBJECT_START", "EXCLUDE_OBJECT_END",
]);

export type LineKind = "extrude" | "travel" | "quiet" | "other";

/** Tracks extrusion mode and E position to tell printing from retracting/wiping. */
export class LineClassifier {
  private relE = false;
  private relAll = false;
  private eModeRel = false;
  private e = 0;
  /** Last absolute Z commanded (G90), or null. */
  z: number | null = null;
  /** The last classified line commanded Z (absolute, or relative with a known Z). */
  zSet = false;

  classify(line: string): LineKind {
    this.zSet = false;
    const { code, params } = parseCmd(line);
    if (code === "") return "quiet";
    if (code === "M82") this.eModeRel = false;
    if (code === "M83") this.eModeRel = true;
    if (code === "G91") this.relAll = true;
    if (code === "G90") this.relAll = false;
    this.relE = this.relAll || this.eModeRel;
    if (code === "G92") {
      // Bare G92 zeroes every axis; G92 X/Y/Z redefines positions: not harmless.
      if (params.size === 0) this.e = 0;
      if (params.size === 0 || params.has("X") || params.has("Y") || params.has("Z")) return "other";
      if (params.has("E")) this.e = params.get("E")!;
      return "quiet";
    }
    if (code === "G0" || code === "G1" || code === "G2" || code === "G3") {
      const xy = params.has("X") || params.has("Y") || params.has("I") || params.has("J");
      let extruding = false;
      if (params.has("E")) {
        const v = params.get("E")!;
        extruding = this.relE ? v > 0 : v > this.e;
        this.e = this.relE ? this.e + v : v;
      }
      if (params.has("Z")) {
        this.z = this.relAll ? (this.z === null ? null : this.z + params.get("Z")!) : params.get("Z")!;
        this.zSet = true;
      }
      if (!xy) return "quiet"; // retract/unretract, z-hop, feed rate
      return extruding ? "extrude" : "travel";
    }
    return QUIET_CODES.has(code) ? "quiet" : "other";
  }
}

/** Commands that change the G-code offset outside our control (refused after the first patch). */
const OFFSET_CMD = /^\s*(SET_GCODE_OFFSET|RESTORE_GCODE_STATE|M290)\b/i;

/** Klipper upper-cases object names; Orca appends `_id_<n>_copy_<m>` to EXCLUDE_OBJECT names. */
export function normalizeLabel(name: string): string {
  return name.replace(/_id_\d+_copy_\d+$/i, "").toUpperCase();
}

const um = (mm: number) => Math.round(mm * 1000);
const fmtUm = (v: number) => (v / 1000).toFixed(3);

interface Segment {
  name: string;
  start: number;
  end: number;
}

function findSegments(lines: string[]): { format: LabelFormat; segments: Segment[] } {
  const hasExclude = lines.some((l) => EXCL_START.test(l));
  const format: LabelFormat = hasExclude ? "exclude_object" : "comment";
  const segments: Segment[] = [];
  let open: { name: string; start: number } | null = null;
  const idOf = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let startName: string | null = null;
    let startId: string | null = null;
    let isEnd = false;
    let endName: string | null = null;
    if (format === "exclude_object") {
      const m = EXCL_START.exec(l);
      if (m) {
        startName = m[1] ?? m[2] ?? m[3];
        const cp = /_copy_(\d+)$/i.exec(startName);
        startId = /_id_(\d+)_copy_\d+$/i.exec(startName)?.[1] ?? null;
        if (cp && cp[1] !== "0") throw new Error(`Line ${i + 1}: object "${startName}" is an extra copy; slice the ladder 3MF unmodified (one instance per patch)`);
      }
      else if (EXCL_END.test(l)) {
        isEnd = true;
        const n = /NAME=(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(l);
        endName = n ? (n[1] ?? n[2] ?? n[3]) : null;
      }
    } else {
      const m = CMT_START.exec(l);
      if (m) {
        startName = m[1];
        startId = m[2] ?? null;
        if (m[3] !== undefined && m[3] !== "0") throw new Error(`Line ${i + 1}: object "${startName}" copy ${m[3]} is an extra copy; slice the ladder 3MF unmodified (one instance per patch)`);
      }
      else {
        const e = CMT_END.exec(l);
        if (e) {
          isEnd = true;
          endName = e[1];
        }
      }
    }
    if (startName !== null) {
      // A patch duplicated in the slicer keeps its name but gets a new id.
      const key = normalizeLabel(startName);
      const seenId = idOf.get(key);
      if (startId !== null && seenId !== undefined && seenId !== startId) {
        throw new Error(`Line ${i + 1}: object "${key}" appears twice (ids ${seenId} and ${startId}); slice the ladder 3MF unmodified (one instance per patch)`);
      }
      if (startId !== null) idOf.set(key, startId);
      if (open) throw new Error(`Line ${i + 1}: object "${startName}" starts before "${open.name}" ends (nested labels)`);
      open = { name: startName, start: i };
    } else if (isEnd) {
      if (!open) throw new Error(`Line ${i + 1}: object end without a start`);
      if (endName && normalizeLabel(endName) !== normalizeLabel(open.name)) {
        throw new Error(`Line ${i + 1}: end of "${endName}" while "${open.name}" is open`);
      }
      segments.push({ name: open.name, start: open.start, end: i });
      open = null;
    }
  }
  if (open) throw new Error(`Object "${open.name}" (line ${open.start + 1}) never ends`);
  return { format, segments };
}

/**
 * @throws with a clear message (and produces nothing) when labels are missing,
 * an object is unknown, the layout does not match the G-code, an offset is out
 * of range, or the offsets would not return to exactly 0.
 */
export function prepareLadderGcode(gcode: string, layout: OffsetLayout, opts: PrepareOptions = {}): PrepareResult {
  const coarse = layout.kind === "klipper-bed-mesh-coarse";
  const failSafe = coarse || !!opts.failSafe;
  const hopMm = failSafe ? (opts.hop ?? FAIL_SAFE_HOP) : 0;
  if (!(hopMm >= 0 && hopMm <= MAX_HOP)) throw new Error(`hop must be in [0, ${MAX_HOP}] mm (got ${opts.hop})`);
  const maxOffset = maxOffsetOf(layout);
  if (gcode.includes(LADDER_TAG)) throw new Error("This G-code already has ladder offsets injected; use the slicer's original output");
  const eol = gcode.includes("\r\n") ? "\r\n" : "\n";
  const lines = gcode.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const { format, segments } = findSegments(lines);
  if (!segments.length) {
    throw new Error(
      "No object labels found. In OrcaSlicer enable 'Label objects' (Process > Others) or 'Exclude objects' for this project, then slice again.",
    );
  }

  const byName = new Map<string, { name: string; offset: number }>(layout.patches.map((s) => [s.name.toUpperCase(), s]));
  // The binding frame is printed at offset 0, like a brim: its own label, never a patch.
  const frameKey = layout.frame ? FRAME_NAME.toUpperCase() : null;
  const isFrame = (n: string) => frameKey !== null && normalizeLabel(n) === frameKey;
  const unknown = [...new Set(segments.map((s) => s.name).filter((n) => !byName.has(normalizeLabel(n)) && !isFrame(n)))];
  if (unknown.length) {
    throw new Error(`Unknown object(s) in G-code (not in the ladder layout): ${unknown.slice(0, 10).join(", ")}${unknown.length > 10 ? ", …" : ""}`);
  }
  const counts = new Map<string, number>();
  for (const s of segments) counts.set(normalizeLabel(s.name), (counts.get(normalizeLabel(s.name)) ?? 0) + 1);
  const missing = layout.patches.filter((s) => !counts.has(s.name.toUpperCase())).map((s) => s.name);
  if (frameKey && !counts.has(frameKey)) missing.push(FRAME_NAME);
  if (missing.length) {
    throw new Error(
      `Layout does not match the G-code: ${missing.length} patch(es) were not printed (${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", …" : ""}). Slice the unmodified ladder 3MF.`,
    );
  }
  if (layout.kind === "klipper-bed-mesh-coarse") {
    for (const s of layout.patches) {
      const decoded = parseCoarseName(s.name);
      if (!decoded || decoded.rank !== s.rank || um(decoded.offset) !== um(s.offset)) throw new Error(`Layout patch "${s.name}" does not match its rank/offset`);
    }
  } else {
    for (const s of layout.patches) {
      const decoded = parsePatchName(s.name);
      if (!decoded || decoded.zx !== s.zx || decoded.zy !== s.zy || decoded.i !== s.i || decoded.j !== s.j || um(decoded.offset) !== um(s.offset)) {
        throw new Error(`Layout patch "${s.name}" does not match its zone/position/offset`);
      }
    }
  }
  for (const s of layout.patches) {
    if (Math.abs(s.offset) > maxOffset + 1e-9) throw new Error(`Patch ${s.name}: |offset| ${s.offset} exceeds ${maxOffset} mm`);
  }
  /** Highest offset (≥ 0): what the nozzle must clear over the patches. */
  const offsetLift = Math.max(0, ...layout.patches.map((p) => um(p.offset)));
  /** Travel height: the highest offset, plus the fail-safe hop. */
  const lift = offsetLift + um(hopMm);
  const minOffset = Math.min(...layout.patches.map((p) => um(p.offset)));

  // Classify every line; segment occurrence per line (-1 outside any label).
  const segOf = new Int32Array(lines.length).fill(-1);
  segments.forEach((seg, k) => {
    if (isFrame(seg.name)) return; // frame lines count as non-patch (offset 0)
    for (let i = seg.start; i <= seg.end; i++) segOf[i] = k;
  });
  const cls = new LineClassifier();
  const kinds: LineKind[] = [];
  /** Z commanded on each line (NaN: none; -Infinity: Z commanded but unknown). */
  const zAt = new Float64Array(lines.length).fill(NaN);
  let firstLayerZ: number | null = null;
  /** Highest Z of any patch extrusion (the ladder's top before offsets). */
  let maxPatchZ = -Infinity;
  /** Highest Z of any extrusion (the frame's second layer is above the patches). */
  let maxZ = -Infinity;
  /**
   * Lowest nominal Z a line's move passes through (NaN: unknown): the Z after
   * it, or for a move that also changes X/Y (slope/spiral lift, layer-change
   * travel) the lower of its start and end, since it climbs at a slant.
   */
  const zNom = new Float64Array(lines.length).fill(NaN);
  /**
   * Highest physical top printed before each line, µm (-Infinity: nothing
   * yet): patch extrusions at their Z + offset, everything else at its Z.
   */
  const patchTopBefore = new Float64Array(lines.length).fill(-Infinity);
  const otherTopBefore = new Float64Array(lines.length).fill(-Infinity);
  let patchTop = -Infinity;
  let otherTop = -Infinity;
  for (let i = 0; i < lines.length; i++) {
    patchTopBefore[i] = patchTop;
    otherTopBefore[i] = otherTop;
    const zStart = cls.z;
    kinds.push(cls.classify(lines[i]));
    if (cls.z !== null) zNom[i] = movesXY(lines[i]) ? (zStart === null ? NaN : Math.min(zStart, cls.z)) : cls.z;
    if (kinds[i] === "extrude" && cls.z !== null) {
      if (segOf[i] >= 0) patchTop = Math.max(patchTop, um(cls.z) + um(byName.get(normalizeLabel(segments[segOf[i]].name))!.offset));
      else otherTop = Math.max(otherTop, um(cls.z));
    }
    if (cls.zSet) zAt[i] = cls.z ?? -Infinity;
    if (kinds[i] === "extrude" && cls.z !== null) maxZ = Math.max(maxZ, cls.z);
    if (kinds[i] === "extrude" && segOf[i] >= 0 && cls.z !== null) maxPatchZ = Math.max(maxPatchZ, cls.z);
    if (firstLayerZ === null && kinds[i] === "extrude" && segOf[i] >= 0) firstLayerZ = cls.z;
  }
  // After the first patch nothing else may change the G-code offset: our
  // relative adjustments (and the sum returning to 0) assume they are the only ones.
  const firstPatchLine = kinds.findIndex((k, i) => k === "extrude" && segOf[i] >= 0);
  for (let i = firstPatchLine < 0 ? lines.length : firstPatchLine; i < lines.length; i++) {
    if (OFFSET_CMD.test(lines[i]) || (kinds[i] === "other" && /^\s*G92\b/i.test(lines[i]))) {
      throw new Error(
        `Line ${i + 1}: "${lines[i].trim()}" changes the G-code offset or position during the ladder; remove it from the slicer's G-code (custom/end G-code) and slice again`,
      );
    }
  }
  // Fail-safe: patches printed in ascending order of offset (the frame, at 0, in its place among them).
  const printOrder: string[] = [];
  {
    const seen = new Set<string>();
    let prevOff = -Infinity;
    let prevName = "";
    for (const seg of segments) {
      const key = normalizeLabel(seg.name);
      if (seen.has(key)) continue;
      seen.add(key);
      const off = isFrame(seg.name) ? 0 : um(byName.get(key)!.offset);
      if (!isFrame(seg.name)) printOrder.push(byName.get(key)!.name);
      if (failSafe && off < prevOff) {
        throw new Error(
          `Fail-safe order: ${seg.name} (offset ${fmtUm(off)} mm) is printed after ${prevName} (offset ${fmtUm(prevOff)} mm). The patches must print from the lowest offset to the highest: in OrcaSlicer set Others > Special mode > Intra-layer order (print_order) to "As object list" for this project (the generated 3MF lists the objects in that order), slice again${coarse ? "" : ", or pass fail_safe: false"}. A 3MF from v1.3 or older lists the objects in another order: generate it again first.`,
        );
      }
      prevOff = off;
      prevName = seg.name;
    }
  }
  // Coarse test: one layer, sliced at the layout's layer height (its offsets assume it).
  if (coarse) {
    const zs = new Set<number>();
    for (let i = 0; i < lines.length; i++) if (kinds[i] === "extrude" && segOf[i] >= 0 && zNom[i] === zNom[i]) zs.add(um(zNom[i]));
    if (zs.size > 1) throw new Error(`The coarse test must be one layer, but its patches print at ${zs.size} heights; slice with First layer height = ${layout.params.layerHeight} mm (Quality > Layer height)`);
    if (firstLayerZ === null || Math.abs(um(firstLayerZ) - um(layout.params.layerHeight)) > 10) {
      throw new Error(
        `The coarse test was generated for a ${layout.params.layerHeight} mm first layer, but the G-code prints it at ${firstLayerZ ?? "?"} mm: set First layer height (initial_layer_print_height) to ${layout.params.layerHeight} for this project, slice again (and revert it afterwards)`,
      );
    }
  }
  // Bed clearance: the lowest patch must stay clear of the bed.
  const baseZ = um(firstLayerZ ?? layout.params.layerHeight);
  if (baseZ + minOffset < um(LADDER_MIN_CLEARANCE)) {
    throw new Error(
      `The lowest patch would print ${fmtUm(baseZ + minOffset)} mm above the bed (first layer ${fmtUm(baseZ)} mm, offset ${fmtUm(minOffset)} mm); at least ${LADDER_MIN_CLEARANCE} mm is required. Use a smaller negative offset or a thicker first layer.`,
    );
  }

  // Constraints: extrusions (patch offset or 0) and other commands; EOF = 0.
  // An other command runs at the base before any patch, and at the lift after
  // one: the change to it may happen in place (no travel before it), and the
  // lift is >= every patch, so that change only ever moves the nozzle up.
  const OTHER = Number.MIN_SAFE_INTEGER;
  interface Constraint {
    i: number;
    value: number;
    seg: number;
    note?: string;
  }
  const constraints: Constraint[] = [];
  const firstExtrusionOfSeg = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const k = kinds[i];
    if (k === "extrude") {
      const sg = segOf[i];
      if (sg >= 0) {
        const patch = byName.get(normalizeLabel(segments[sg].name))!;
        const first = !firstExtrusionOfSeg.has(sg);
        firstExtrusionOfSeg.add(sg);
        constraints.push({ i, value: um(patch.offset), seg: sg, note: first ? `${patch.name} offset ${fmtUm(um(patch.offset))}` : undefined });
      } else constraints.push({ i, value: 0, seg: -1 });
    } else if (k === "other") constraints.push({ i, value: OTHER, seg: -1 });
  }
  segments.forEach((seg, k) => {
    if (!isFrame(seg.name) && !firstExtrusionOfSeg.has(k)) throw new Error(`Object "${seg.name}" (line ${seg.start + 1}) has no extrusion`);
  });
  constraints.push({ i: lines.length, value: 0, seg: -1 });

  // End G-code: reset to 0 (no MOVE) just before the first non-ladder command
  // after the last extrusion, so PRINT_END and other end macros run at the
  // user's own offset (a macro that sets an absolute offset is then not
  // undone by a later relative reset). Without MOVE Klipper applies the
  // change only on the next absolute Z move; X/Y moves and relative Z moves
  // keep the nozzle's height. So this is safe unless a later absolute Z move
  // in the file goes below the top of the ladder at the lift; then the reset
  // stays at the end of the file.
  let lastExtrusion = -1;
  for (let k = 0; k < constraints.length; k++) if (constraints[k].i < lines.length && kinds[constraints[k].i] === "extrude") lastExtrusion = k;
  let endReset = -1; // line index
  for (let k = lastExtrusion + 1; k < constraints.length - 1; k++) {
    if (constraints[k].value === OTHER) {
      endReset = constraints[k].i;
      break;
    }
  }
  // Physical top of what was printed: patches at up to their Z + the lift,
  // everything else (frame, brim) at its own Z.
  const tailFloor = Math.max(um(Number.isFinite(maxPatchZ) ? maxPatchZ : (firstLayerZ ?? layout.params.layerHeight)) + lift, Number.isFinite(maxZ) ? um(maxZ) : 0);
  const endCmdFound = endReset >= 0;
  if (endReset >= 0) {
    for (let i = endReset; i < lines.length; i++) {
      if (!Number.isNaN(zAt[i]) && um(zAt[i]) < tailFloor) {
        endReset = -1;
        break;
      }
    }
  }

  const inserts = new Map<number, string[]>();
  let inserted = 0;
  let cur = 0;
  const adjust = (at: number, target: number, note: string, always = false) => {
    const delta = target - cur;
    if (delta === 0 && !always) return;
    const list = inserts.get(at) ?? [];
    list.push(`SET_GCODE_OFFSET Z_ADJUST=${fmtUm(delta)} MOVE=1 ${LADDER_TAG} ${note}`);
    inserts.set(at, list);
    inserted++;
    cur = target;
  };

  const labelStarts = new Set(segments.map((sg) => sg.start));
  /** An object label (any format) started between the last extrusion and line i (inclusive). */
  const labelSinceExtrusion = new Uint8Array(lines.length);
  /** The first such label's line (-1: none). A lift goes there: if that object is excluded, a lift inside its block would not move. */
  const firstLabelSince = new Int32Array(lines.length).fill(-1);
  /** An object's end label lies between the last extrusion and line i: a wipe there is no longer "right after" it. */
  const endSinceExtrusion = new Uint8Array(lines.length);
  const isEnd = (l: string) => (format === "exclude_object" ? EXCL_END.test(l) : CMT_END.test(l));
  for (let i = 0, first = -1, ended = 0; i < lines.length; i++) {
    if (labelStarts.has(i) && first < 0) first = i;
    if (isEnd(lines[i])) ended = 1;
    if (kinds[i] === "extrude") {
      first = -1;
      ended = 0;
    }
    labelSinceExtrusion[i] = first >= 0 ? 1 : 0;
    firstLabelSince[i] = first;
    endSinceExtrusion[i] = ended;
  }
  /** Where a lift needed at line i goes: before the first object label since the last extrusion, else at i. */
  const liftLine = (i: number) => (firstLabelSince[i] >= 0 ? firstLabelSince[i] : i);
  /**
   * The nozzle at line i, at adjustment `at`, is at least max(lift, 0.1 mm)
   * above every patch printed so far and not below anything else printed
   * (the slicer's own height there), e.g. the frame's second layer: 0.4 mm
   * over patches that reach at most 0.2 + the lift. Then a travel or command
   * needs no lift.
   */
  const clearsAll = (i: number, at: number) =>
    !Number.isNaN(zNom[i]) && um(zNom[i]) + at >= patchTopBefore[i] + clearMarginUm(offsetLift) && um(zNom[i]) + at >= otherTopBefore[i];
  let prev: Constraint = { i: -1, value: 0, seg: -1 };
  let patchSeen = false;
  /** Height of the last thing printed (nothing yet: -Infinity). */
  let lastPrinted = -Infinity;
  let endDone = false;
  // Moved away from the last extrusion: by a travel outside the first wipe block after it (end label
  // or not: that wipe ends over what was printed). Kept across commands, which do not move the nozzle.
  // Only the first wipe block counts as staying put (Orca emits one).
  let wipe1 = false;
  let wipe1Done = true;
  let moved = true;
  for (const c of constraints) {
    // Lines strictly between prev and c are travel or quiet.
    const prevIsExtrusion = prev.i >= 0 && kinds[prev.i] === "extrude";
    let inWipe = false;
    let wipeDone = !prevIsExtrusion;
    let firstFree = -1;
    let lastTravel = -1;
    if (prevIsExtrusion) {
      wipe1 = false;
      wipe1Done = false;
      moved = false;
    }
    for (let i = prev.i + 1; i < c.i; i++) {
      if (!wipe1Done) {
        if (WIPE_START.test(lines[i])) wipe1 = true;
        else if (WIPE_END.test(lines[i]) && wipe1) wipe1Done = true;
      }
      if (kinds[i] === "travel" && (wipe1Done || !wipe1)) moved = true;
      // A wipe after the object's end label runs outside its block (Moonraker can
      // turn comment labels into EXCLUDE_OBJECT): it is an ordinary travel then.
      if (!wipeDone && endSinceExtrusion[i]) wipeDone = true;
      if (!wipeDone) {
        if (WIPE_START.test(lines[i])) inWipe = true;
        else if (WIPE_END.test(lines[i]) && inWipe) wipeDone = true; // only the first wipe block
      }
      if (kinds[i] !== "travel") continue;
      lastTravel = i;
      if (!wipeDone && inWipe) continue; // wipe over what was just printed: stays at its height
      wipeDone = true;
      if (firstFree < 0) firstFree = i;
    }
    const samePatch = prev.seg >= 0 && prev.seg === c.seg;
    // No skip when an object's label starts among these travels: if that object
    // is excluded at runtime, Klipper drops its moves (hop included) and runs
    // the next kept move as one straight line from the last printed point.
    let travelsClear = firstFree >= 0;
    for (let i = firstFree; travelsClear && i >= 0 && i <= lastTravel; i++) if (kinds[i] === "travel" && (labelSinceExtrusion[i] || !clearsAll(i, cur))) travelsClear = false;
    // Fail-safe: a travel is lifted even where it clears every patch (the frame's layer 2). On the
    // first real 245 mm print the band curled up and the frame's layer 2 caught it.
    if (failSafe) travelsClear = false;
    if (firstFree >= 0 && !samePatch && patchSeen && !endDone && !travelsClear) {
      // Lift before the next object's start label if there is one before the
      // travel: if that object is excluded at runtime, Klipper drops the moves
      // of its block (the offset commands still run, only their MOVE is
      // suppressed), so the lift goes before the label to happen with a move
      // the nozzle actually makes.
      adjust(liftLine(firstFree), lift, "travel lift");
    }
    const at = lastTravel >= 0 ? lastTravel + 1 : c.i;
    // Never lower the nozzle in place below what it has just printed: a
    // downward change needs a travel away first.
    if (c.i < lines.length && c.value !== OTHER && c.value < cur && c.value < lastPrinted && !moved && prev.i >= 0) {
      throw new Error(
        `Line ${c.i + 1}: no travel move before this extrusion, so lowering the nozzle to ${fmtUm(c.value)} mm would happen on top of what was just printed; refusing`,
      );
    }
    if (endReset >= 0 && c.i === endReset) {
      // First up to the lift (in place, only ever upward: lift >= every
      // offset): the end G-code may move in X/Y before it lifts. Then back to
      // 0 without a move, so the nozzle stays at the lift until an absolute Z
      // move, and macros that set their own offset are not undone later.
      // Always written (even as 0.000) so the end of the ladder is explicit.
      adjust(c.i, lift, "lift before the end G-code");
      {
        const list = inserts.get(c.i) ?? [];
        list.push(`SET_GCODE_OFFSET Z_ADJUST=${fmtUm(-cur)} ${LADDER_TAG} final reset before the end G-code (no move)`);
        inserts.set(c.i, list);
        inserted++;
        cur = 0;
      }
      endDone = true;
    } else if (endDone) {
      // After the final reset: nothing more to do (no extrusions follow).
    } else if (c.i === lines.length) {
      // No MOVE: the toolhead stays where the end G-code left it.
      if (cur !== 0) {
        // Before the file's trailing newline, if it has one.
        const end = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
        // Nothing lifted the nozzle since the last patch: lift in place first (upward only).
        if (patchSeen) adjust(end, lift, "lift before the final reset");
        const list = inserts.get(end) ?? [];
        list.push(`SET_GCODE_OFFSET Z_ADJUST=${fmtUm(-cur)} ${LADDER_TAG} final reset (no move)`);
        inserts.set(end, list);
        inserted++;
        cur = 0;
      }
    } else if (c.value === OTHER) {
      // Never run a command below the base (cur < 0), even where it would clear.
      // Fail-safe: commands are lifted too, even where the nozzle clears every patch (a parking macro
      // between frame extrusions on layer 2 would otherwise move at 0.4 mm over a possibly curled band).
      if (patchSeen && !(cur >= 0 && !failSafe && clearsAll(c.i, cur))) adjust(liftLine(c.i), lift, "lift before non-ladder command");
    } else if (c.note) adjust(at, c.value, c.note, true);
    else adjust(at, c.value, c.seg >= 0 ? `${segments[c.seg].name} offset ${fmtUm(c.value)}` : "base height for non-ladder printing");
    if (c.seg >= 0) patchSeen = true;
    if (c.i < lines.length && kinds[c.i] === "extrude") lastPrinted = c.value;
    prev = c;
  }

  // Header: what was done, and what to do after a cancelled print.
  const head = inserts.get(0) ?? [];
  head.unshift(
    `${LADDER_TAG}: per-patch SET_GCODE_OFFSET Z_ADJUST lines (relative, sum 0)${failSafe ? `; fail-safe: travels between objects ${fmtUm(lift)} mm above the base (${fmtUm(um(hopMm))} mm over the highest offset), patches in ascending offset order` : ""}. If this print is cancelled, the adjustment in effect stays active: run SET_GCODE_OFFSET Z=<your usual offset> (normally 0) or FIRMWARE_RESTART before the next print. ${endReset >= 0 ? "The adjustment is back to 0 (no move) before the end G-code." : "The end G-code runs at the lift and the final reset is the last line (" + (endCmdFound ? "an absolute Z move below the highest patch's Z + the lift follows the last patch" : "no command follows the last patch") + "): if your end G-code/PRINT_END sets an absolute SET_GCODE_OFFSET Z=, run SET_GCODE_OFFSET Z=<your usual offset> after the print."}`,
  );
  inserts.set(0, head);

  const out: string[] = [];
  for (let i = 0; i <= lines.length; i++) {
    const ins = inserts.get(i);
    if (ins) out.push(...ins);
    if (i < lines.length) out.push(lines[i]);
  }
  const result = out.join(eol);
  // Safety nets: removing exactly our lines must reproduce the input, and a
  // line-by-line simulation must show every extrusion at the right height.
  const stripped = result
    .split(eol)
    .filter((l) => !l.includes(LADDER_TAG))
    .join(eol);
  if (stripped !== gcode) throw new Error("Internal check failed: injection changed lines other than its own");
  checkSimulation(result, layout, format, lift, offsetLift);

  const objects = layout.patches.map((s) => ({ name: s.name, offset: s.offset, segments: counts.get(s.name.toUpperCase()) ?? 0 }));
  return {
    gcode: result,
    format,
    objects,
    inserted,
    lift: lift / 1000,
    maxAbsOffset: Math.max(lift, ...layout.patches.map((p) => Math.abs(um(p.offset)))) / 1000,
    firstLayerZ,
    resetBeforeEndGcode: endReset >= 0,
    frameSegments: frameKey ? (counts.get(frameKey) ?? 0) : 0,
    failSafe,
    hop: hopMm,
    printOrder,
  };
}

/**
 * Re-read prepared G-code (separately from the planner; only the line classifier is shared) and check, line by line:
 *   - every extrusion inside a patch runs at that patch's offset, every other
 *     extrusion at 0; every other (non-quiet) command at 0 before the first
 *     patch and at the lift after it (0 after the final reset);
 *   - travel inside one patch and the wipe right after an extrusion stay at the
 *     height of that extrusion; every other travel after the first patch runs
 *     at the lift (never below a patch printed higher than the base);
 *   - the cumulative offset never exceeds the limit and ends at 0.
 * Returns the number of extrusions checked.
 */
/** Clearance over everything printed so far that lets a move skip the lift, µm. */
function clearMarginUm(liftUm: number) {
  return Math.max(liftUm, 100);
}

/** A G0-G3 move with an X or Y word: it travels sideways (a Z change on it is a slant, not a vertical hop). */
function movesXY(line: string) {
  const code = line.split(";", 1)[0];
  // X/Y, or an arc's centre/radius (I/J/R): a spiral lift `G2 Z.6 I1.2 J0` circles sideways.
  return /^\s*G0*[0-3](?![0-9])/i.test(code) && /[XYIJR]\s*[-+.\d]/i.test(code.replace(/^\s*G0*[0-3]/i, ""));
}

export function checkSimulation(gcode: string, layout: OffsetLayout, format: LabelFormat, liftUm: number, offsetLiftUm = liftUm) {
  const byName = new Map(layout.patches.map((s) => [s.name.toUpperCase(), um(s.offset)]));
  const frameKey = layout.frame ? FRAME_NAME.toUpperCase() : null;
  const maxUm = um(maxOffsetOf(layout));
  if (offsetLiftUm > maxUm || offsetLiftUm < 0 || liftUm < offsetLiftUm || liftUm > offsetLiftUm + um(MAX_HOP)) throw new Error("lift exceeds the limit");
  const cls = new LineClassifier();
  let cur = 0;
  let inside: { value: number; occ: number } | null = null;
  let occ = 0;
  let last: { value: number; occ: number; extrusion: boolean } = { value: 0, occ: -1, extrusion: false };
  let inWipe = false;
  let wipeOpen = false; // still in the wipe right after an extrusion
  let wipe1Open = false; // same, but not closed by an end label: that wipe still ends where it was printed
  let patchSeen = false;
  let movedAway = true;
  let lastPrinted = -Infinity;
  let ended = false; // past the final reset (no MOVE)
  let topUm: number | null = null;
  /** Highest physical top printed so far, µm: patches (Z + offset) and everything else (Z). */
  let patchTopUm = -Infinity;
  let otherTopUm = -Infinity;
  /** An object label started since the last extrusion: travels there never skip the lift (exclude_object). */
  let labelSinceExtrusion = false;
  /** Adjustment in force at the first object label since the last extrusion. */
  let curAtLabel = 0;
  /** Lowest nominal Z of the current line's move (see `zNom` in the planner). */
  let zLow: number | null = null;
  const clears = () => zLow !== null && um(zLow) + cur >= patchTopUm + clearMarginUm(offsetLiftUm) && um(zLow) + cur >= otherTopUm;
  let n = 0;
  const fail = (msg: string, l: string) => {
    throw new Error(`Internal check failed: ${msg}: ${l}`);
  };
  for (const raw of gcode.split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (l.includes(LADDER_TAG)) {
      if (l.startsWith(LADDER_TAG)) continue; // header comment
      const m = /^SET_GCODE_OFFSET Z_ADJUST=([-+]?\d+\.\d+)(?: MOVE=1)? ;/.exec(l);
      if (!m) throw new Error(`Malformed ladder line: ${l}`);
      const d = um(Number(m[1]));
      if (ended) fail("ladder line after the final reset", l);
      if (!l.includes(" MOVE=1 ")) {
        if (patchSeen && cur !== liftUm) fail(`final reset from ${fmtUm(cur)} mm instead of the lift ${fmtUm(liftUm)} mm (the nozzle would stay lower than the ladder's top)`, l);
        ended = true;
      }
      if (d < 0 && l.includes(" MOVE=1 ") && !movedAway && cur + d < lastPrinted) {
        fail("nozzle lowered in place below what was just printed (no travel away first)", l);
      }
      cur += d;
      if (cur < -maxUm || cur > Math.max(maxUm, liftUm)) throw new Error(`Cumulative Z_ADJUST would reach ${fmtUm(cur)} mm (limit -${fmtUm(maxUm)}..+${fmtUm(Math.max(maxUm, liftUm))})`);
      continue;
    }
    const start = format === "exclude_object" ? EXCL_START.exec(l) : CMT_START.exec(l);
    if (start) {
      const key = normalizeLabel(start[1] ?? start[2] ?? start[3]);
      const v = byName.get(key);
      if (!labelSinceExtrusion) curAtLabel = cur;
      labelSinceExtrusion = true;
      if (key === frameKey) inside = null; // the frame prints at 0, like any non-patch extrusion
      else if (v === undefined) fail("unknown object", l);
      else inside = { value: v, occ: ++occ };
    } else if (format === "exclude_object" ? EXCL_END.test(l) : CMT_END.test(l)) {
      inside = null;
      wipeOpen = false; // a wipe after the end label runs outside the object's block
    }
    if (WIPE_START.test(l)) inWipe = true;
    else if (WIPE_END.test(l)) {
      if (inWipe) {
        wipeOpen = false; // only the first wipe block after an extrusion
        wipe1Open = false;
      }
      inWipe = false;
    }
    const zStart = cls.z;
    const kind = cls.classify(l);
    zLow = cls.z === null ? null : movesXY(l) ? (zStart === null ? null : Math.min(zStart, cls.z)) : cls.z;
    if (ended) {
      // Offset back to 0 without a move: only an absolute Z move applies it,
      // and none may go below the ladder's top at the lift.
      if (kind === "extrude") fail("extrusion after the final reset", l);
      if (cls.zSet && (cls.z === null || um(cls.z) < (topUm ?? um(layout.params.layerHeight) + liftUm))) fail("Z move below the ladder's top after the final reset", l);
      continue;
    }
    if (kind === "extrude") labelSinceExtrusion = false;
    if (kind === "extrude" && cls.z !== null) {
      if (inside) patchTopUm = Math.max(patchTopUm, um(cls.z) + inside.value);
      else otherTopUm = Math.max(otherTopUm, um(cls.z));
    }
    if (kind === "extrude") {
      // Physical top: a patch at up to its Z + the lift, anything else at its Z.
      if (cls.z !== null) topUm = Math.max(topUm ?? -Infinity, um(cls.z) + (inside ? liftUm : 0));
      n++;
      const want = inside ? inside.value : 0;
      if (cur !== want) fail(`extrusion at ${fmtUm(cur)} mm instead of ${fmtUm(want)} mm`, l);
      last = { value: want, occ: inside ? inside.occ : -1, extrusion: true };
      if (inside) patchSeen = true;
      wipeOpen = true;
      wipe1Open = true;
      movedAway = false;
      lastPrinted = want;
    } else if (kind === "other") {
      const want = patchSeen ? liftUm : 0;
      // A command where the nozzle clears everything printed so far may run lower than the lift.
      const skipped = patchSeen && cur >= 0 && clears();
      if (cur !== want && !skipped) fail(`command at ${fmtUm(cur)} mm instead of ${fmtUm(want)} mm`, l);
      if (patchSeen && !skipped && labelSinceExtrusion && curAtLabel !== liftUm) fail(`lift for this command after an object label, not before it (${fmtUm(curAtLabel)} mm at the label; an excluded object would not move)`, l);
      last = { value: want, occ: -1, extrusion: false };
      wipeOpen = false; // a command does not move the nozzle: wipe1Open stays
    } else if (kind === "travel") {
      // The first wipe ends over what was just printed: it never counts as moving away.
      if (!(wipe1Open && inWipe)) {
        movedAway = true;
        wipe1Open = false;
      }
      if (wipeOpen && inWipe) {
        // At the height just printed, or already lifted (never lower).
        if (cur !== last.value && cur !== liftUm) fail(`wipe at ${fmtUm(cur)} mm instead of ${fmtUm(last.value)} mm`, l);
        continue;
      }
      wipeOpen = false;
      const inPatch = inside !== null && last.occ === inside.occ;
      if (inPatch) {
        if (cur !== inside!.value && cur !== liftUm) fail(`travel inside a patch at ${fmtUm(cur)} mm`, l);
      } else if (patchSeen && labelSinceExtrusion && curAtLabel !== liftUm) {
        fail(`travel after an object label lifted only inside it (${fmtUm(curAtLabel)} mm at the label; an excluded object's moves are dropped)`, l);
      } else if (patchSeen && cur !== liftUm && (labelSinceExtrusion || !clears())) fail(`travel between patches at ${fmtUm(cur)} mm instead of the lift ${fmtUm(liftUm)} mm (and below what was printed)`, l);
    }
  }
  if (cur !== 0) throw new Error(`Cumulative Z_ADJUST does not return to 0 (ends at ${fmtUm(cur)} mm)`);
  return n;
}

/** Sum (µm) of every Z_ADJUST we inserted; 0 for a correctly prepared file. */
export function verifyLadderOffsets(gcode: string): number {
  let sum = 0;
  for (const l of gcode.split("\n")) {
    if (!l.includes(LADDER_TAG) || l.startsWith(LADDER_TAG)) continue;
    const m = /^SET_GCODE_OFFSET Z_ADJUST=([-+]?\d+\.\d+)/.exec(l);
    if (!m) throw new Error(`Malformed ladder line: ${l}`);
    sum += um(Number(m[1]));
  }
  return sum;
}
