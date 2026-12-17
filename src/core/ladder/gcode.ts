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
import { LADDER_PROJECT_SETTINGS } from "./threemf";

export const LADDER_TAG = "; klipper-bed-mesh ladder";

/** A layout whose objects get per-object Z offsets: the fine ladder or the coarse Z test. */
export type OffsetLayout = LadderLayout | CoarseLayout;

/** Default extra travel height (mm above the highest offset) in fail-safe mode. */
export const FAIL_SAFE_HOP = 0.4;
/**
 * Fail-safe hop for the coarse test, mm: its offsets span 0.4 mm and a dragged patch can stand up
 * higher than a ladder patch, so it keeps v1.4's 1 mm (its travels are few and short).
 */
export const COARSE_FAIL_SAFE_HOP = 1;
/** Length of travel over which the nozzle comes down to (or climbs from) a print height, mm. */
export const RAMP_MM = 3;
/** Shorter moves than this are not used as slopes (the nozzle then moves in Z where it stands). */
const MIN_RAMP_MM = 0.5;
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
  /**
   * Heat soak before the first extrusion, minutes (0 = none, at most MAX_HEAT_SOAK):
   * the patches print in ascending offset, i.e. in time order, so a bed and
   * frame still warming up skew the low offsets. The nozzle waits at
   * `standbyTemp` (it would ooze at printing temperature), then heats back to
   * the temperature the start G-code set (the last M104/M109 S before it).
   */
  heatSoakMinutes?: number;
  /** Nozzle temperature during the heat soak, °C (default STANDBY_TEMP; never above the printing temperature). */
  standbyTemp?: number;
}

/** Longest heat soak accepted, minutes. */
export const MAX_HEAT_SOAK = 60;
/** Default nozzle temperature during a heat soak, °C (PLA barely oozes here). */
export const STANDBY_TEMP = 150;
/** Nozzle temperatures the heat soak accepts as the printing temperature to come back to, °C. */
const MIN_PRINT_TEMP = 150;
const MAX_PRINT_TEMP = 350;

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
  /** Heat soak inserted before the first extrusion, minutes (0: none). */
  heatSoakMinutes: number;
  /** Nozzle temperatures of the heat soak (standby, then printing), °C; null without one. */
  heatSoakTemps: { standby: number; print: number } | null;
  /**
   * Ladder project settings (LADDER_PROJECT_SETTINGS) the slice was not made with, from the slicer's
   * config block at the end of the G-code (none when there is no config block, or for the coarse test).
   * Advice only: the G-code is still prepared.
   */
  settingsWarnings: string[];
  /** Z moves made where the nozzle stands, after the first patch (MOVE=1 with a non-zero change). */
  standstillZMoves: number;
  /** Sloped moves inserted: climbs while moving and slopes down into a start point. */
  slopeMoves: number;
}

const EXCL_START = /^\s*EXCLUDE_OBJECT_START\s+NAME=(?:"([^"]*)"|'([^']*)'|(\S+))/i;
const EXCL_END = /^\s*EXCLUDE_OBJECT_END\b/i;
const CMT_START = /^;\s*printing object (\S+)(?: id:(\d+))?(?: copy (\d+))?\s*$/;
const CMT_END = /^;\s*stop printing object (\S+)(?: id:\d+)?(?: copy \d+)?\s*$/;
const WIPE_START = /^;\s*WIPE_START\b/;
const WIPE_END = /^;\s*WIPE_END\b/;
const LAYER_CHANGE = /^;\s*LAYER_CHANGE\b/;
/** A slope or short hop this close (mm, bounding boxes) to the start G-code's purge line must clear its top too. */
const PURGE_CLEAR_MM = 2;

/** Bounding box of the start G-code's purge extrusions (before the first ;LAYER_CHANGE) and their top, µm. */
class PurgeZone {
  x0 = Infinity;
  y0 = Infinity;
  x1 = -Infinity;
  y1 = -Infinity;
  topUm = -Infinity;
  add(xa: number | null, ya: number | null, xb: number | null, yb: number | null, zUm: number, line = "") {
    // An unknown end: the purge could be anywhere, so it counts everywhere.
    const pts: (number[] | null)[] = [[xa, ya], [xb, yb]].map(([x, y]) => (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y) ? null : [x, y]));
    // An arc bulges past its ends: its whole circle counts (centre start + I/J; R: within 2|R| of the start).
    const cmd = parseCmd(line);
    if ((cmd.code === "G2" || cmd.code === "G3") && pts[0]) {
      const [x0, y0] = pts[0];
      const { params: q } = cmd;
      if (q.has("I") || q.has("J")) {
        const cx = x0 + (q.get("I") ?? 0);
        const cy = y0 + (q.get("J") ?? 0);
        const r = Math.hypot(cx - x0, cy - y0);
        pts.push([cx - r, cy - r], [cx + r, cy + r]);
      } else if (q.has("R") && Number.isFinite(q.get("R"))) {
        const r = 2 * Math.abs(q.get("R")!);
        pts.push([x0 - r, y0 - r], [x0 + r, y0 + r]);
      } else pts.push(null);
    }
    if (pts.some((q) => q === null)) {
      this.x0 = this.y0 = -Infinity;
      this.x1 = this.y1 = Infinity;
    } else for (const [x, y] of pts as number[][]) {
      this.x0 = Math.min(this.x0, x);
      this.y0 = Math.min(this.y0, y);
      this.x1 = Math.max(this.x1, x);
      this.y1 = Math.max(this.y1, y);
    }
    this.topUm = Math.max(this.topUm, zUm);
  }
  /** Top (µm) a move from (xa, ya) to (xb, yb) must clear because of the purge, or -Infinity when it stays away. */
  floor(xa: number, ya: number, xb: number, yb: number): number {
    if (this.topUm === -Infinity) return -Infinity;
    if (![xa, ya, xb, yb].every(Number.isFinite)) return this.topUm;
    const c = PURGE_CLEAR_MM;
    const away = Math.max(xa, xb) < this.x0 - c || Math.min(xa, xb) > this.x1 + c || Math.max(ya, yb) < this.y0 - c || Math.min(ya, yb) > this.y1 + c;
    return away ? -Infinity : this.topUm;
  }
}
/** A travel this short between two extrusions of one object, at the top of everything printed, is not lifted, mm. */
export const SHORT_TRAVEL_MM = 2;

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
  /** That Z was absolute (G90): Klipper applies a pending SET_GCODE_OFFSET only on an absolute Z move. */
  zAbs = false;
  /** Nozzle X/Y after the last classified line (null: unknown). */
  x: number | null = null;
  y: number | null = null;
  /** The last classified line was a straight move (G0/G1) in absolute X/Y (G90). */
  straightAbs = false;

  classify(line: string): LineKind {
    this.zSet = false;
    this.zAbs = false;
    this.straightAbs = false;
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
      if (params.size === 0 || params.has("X") || params.has("Y") || params.has("Z")) this.x = this.y = this.z = null;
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
        this.zAbs = !this.relAll;
      }
      if (params.has("X")) this.x = this.relAll ? (this.x === null ? null : this.x + params.get("X")!) : params.get("X")!;
      if (params.has("Y")) this.y = this.relAll ? (this.y === null ? null : this.y + params.get("Y")!) : params.get("Y")!;
      this.straightAbs = (code === "G0" || code === "G1") && !this.relAll;
      if (!xy) return "quiet"; // retract/unretract, z-hop, feed rate
      return extruding ? "extrude" : "travel";
    }
    if (QUIET_CODES.has(code)) return "quiet";
    // A macro or homing may move the nozzle anywhere.
    this.x = this.y = null;
    return "other";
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
  const hopMm = failSafe ? (opts.hop ?? (coarse ? COARSE_FAIL_SAFE_HOP : FAIL_SAFE_HOP)) : 0;
  if (!(hopMm >= 0 && hopMm <= MAX_HOP)) throw new Error(`hop must be in [0, ${MAX_HOP}] mm (got ${opts.hop})`);
  const soak = opts.heatSoakMinutes ?? 0;
  if (!(Number.isInteger(soak) && soak >= 0 && soak <= MAX_HEAT_SOAK)) throw new Error(`heat soak must be a whole number of minutes in [0, ${MAX_HEAT_SOAK}] (got ${opts.heatSoakMinutes})`);
  const standbyWanted = opts.standbyTemp ?? STANDBY_TEMP;
  if (!(Number.isFinite(standbyWanted) && standbyWanted >= 0 && standbyWanted <= 300)) throw new Error(`standby temperature must be in [0, 300] °C (got ${opts.standbyTemp})`);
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
  /**
   * Highest top of everything printed before each line, µm, for slopes: the
   * start G-code's purge line (before the slicer's first ;LAYER_CHANGE) is
   * kept apart (`purge`): it counts only for moves that come near it.
   */
  const slopeTopBefore = new Float64Array(lines.length).fill(-Infinity);
  const firstLayerChange = lines.findIndex((l) => LAYER_CHANGE.test(l));
  let slopeTop = -Infinity;
  const purge = new PurgeZone();
  /** Nozzle X/Y and nominal Z after each line (NaN: unknown); zBefore: nominal Z before it. */
  const posX = new Float64Array(lines.length).fill(NaN);
  const posY = new Float64Array(lines.length).fill(NaN);
  const zBefore = new Float64Array(lines.length).fill(NaN);
  /** The line is a straight absolute move (G0/G1, G90). */
  const straight = new Uint8Array(lines.length);
  /** The line commands an absolute Z (applies a pending offset change). */
  const absZ = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    patchTopBefore[i] = patchTop;
    otherTopBefore[i] = otherTop;
    slopeTopBefore[i] = slopeTop;
    const zStart = cls.z;
    zBefore[i] = zStart ?? NaN;
    kinds.push(cls.classify(lines[i]));
    posX[i] = cls.x ?? NaN;
    posY[i] = cls.y ?? NaN;
    straight[i] = cls.straightAbs ? 1 : 0;
    absZ[i] = cls.zAbs ? 1 : 0;
    if (cls.z !== null) zNom[i] = movesXY(lines[i]) ? (zStart === null ? NaN : Math.min(zStart, cls.z)) : cls.z;
    // An extrusion's top is the higher end of its line: one that slopes down is that high at its start.
    const zHigh = cls.z === null ? null : Math.max(cls.z, zStart ?? cls.z);
    if (kinds[i] === "extrude" && zHigh !== null) {
      if (segOf[i] >= 0) patchTop = Math.max(patchTop, um(zHigh) + um(byName.get(normalizeLabel(segments[segOf[i]].name))!.offset));
      else otherTop = Math.max(otherTop, um(zHigh));
      if (segOf[i] >= 0 || i > firstLayerChange) slopeTop = Math.max(slopeTop, segOf[i] >= 0 ? patchTop : um(zHigh));
      else purge.add(i > 0 ? posX[i - 1] : null, i > 0 ? posY[i - 1] : null, posX[i], posY[i], um(zHigh), lines[i]);
    }
    if (cls.zSet) zAt[i] = cls.z ?? -Infinity;
    if (kinds[i] === "extrude" && zHigh !== null) maxZ = Math.max(maxZ, zHigh);
    if (kinds[i] === "extrude" && segOf[i] >= 0 && zHigh !== null) maxPatchZ = Math.max(maxPatchZ, zHigh);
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
  const push = (at: number, line: string) => {
    const list = inserts.get(at) ?? [];
    list.push(line);
    inserts.set(at, list);
  };
  /** Standstill Z moves inserted after the first patch (MOVE=1 with a non-zero change). */
  let standstill = 0;
  /** Sloped moves inserted (climbs and descents). */
  let rampMoves = 0;
  /**
   * Change the offset to `target` at line `at`. Lowering with an absolute Z
   * move of the slicer's ahead (before any X/Y move, other command or label)
   * needs no MOVE: that Z move applies it, as the slicer meant to move there.
   * Otherwise MOVE=1: the nozzle moves in Z where it stands.
   */
  const adjust = (at: number, target: number, note: string, always = false, until = -1) => {
    const delta = target - cur;
    if (delta === 0 && !always) return;
    let move = true;
    if (delta < 0 && until > at) {
      for (let i = at; i < until; i++) {
        if (labelStarts.has(i) || isEnd(lines[i]) || kinds[i] !== "quiet") break;
        if (absZ[i]) {
          move = false;
          break;
        }
        if (zAt[i] === zAt[i] || zAt[i] === -Infinity) break; // relative Z: does not apply a pending change
      }
    }
    push(at, `SET_GCODE_OFFSET Z_ADJUST=${fmtUm(delta)}${move ? " MOVE=1" : ""} ${LADDER_TAG} ${note}${move ? "" : " (applied by the next Z move)"}`);
    inserted++;
    // Applied by the slicer's own Z-only move (MOVE=1 or not): the nozzle moves in Z where it stands.
    if (delta !== 0 && patchSeen) standstill++;
    cur = target;
  };
  const fmtXY = (v: number) => String(Number(v.toFixed(4)));
  /**
   * " F<feed>" of the slicer's travel line a slope move stands in for (its own speed, not the wipe's
   * or the last extrusion's). That line sets the same feed again right after, so the feed the slicer's
   * following lines run at is unchanged. "" when the line has none (the modal feed is the slicer's).
   */
  const feedOf = (i: number) => {
    const f = parseCmd(lines[i]).params.get("F");
    return f !== undefined && Number.isFinite(f) && f > 0 ? ` F${Number(f.toFixed(3))}` : "";
  };
  /** A straight absolute travel line whose start and end are known and that does not move Z. */
  const flatTravel = (i: number) =>
    kinds[i] === "travel" && straight[i] === 1 && !(zAt[i] === zAt[i] || zAt[i] === -Infinity) && i > 0 && [posX[i - 1], posY[i - 1], posX[i], posY[i], zBefore[i]].every(Number.isFinite);
  /** Where the last climb ended inside a travel line (the descent starts after it). */
  let climbStop: { line: number; x: number; y: number; whole: boolean } | null = null;
  /**
   * Climb from the current offset to `target` while moving, instead of in
   * place: on the first move of the slicer's wipe right after the extrusion at
   * `prevI` (it runs back over what was just printed), or else along the first
   * travel line after it (at most RAMP_MM, half of it when it is the last
   * one). Only before any object label since the extrusion, so the climb
   * happens even if the next object is excluded. Returns false when no such
   * move exists (the caller then lifts in place).
   */
  const climb = (prevI: number, limit: number, lastTravel: number, target: number, note: string): boolean => {
    if (prevI < 0 || kinds[prevI] !== "extrude" || target <= cur) return false;
    let inW = false;
    /** Tiny moves the slicer makes before its retract and wipe (end of a loop), at the height just printed. */
    let skipped = 0;
    for (let i = prevI + 1; i < limit; i++) {
      if (labelStarts.has(i) || isEnd(lines[i]) || kinds[i] === "other" || kinds[i] === "extrude") return false;
      if (WIPE_START.test(lines[i])) inW = true;
      // A wipe of only tiny moves (all skipped below) stayed at the printed height: climb on the travel after it.
      else if (WIPE_END.test(lines[i])) inW = false;
      if (zAt[i] === zAt[i] || zAt[i] === -Infinity) return false; // the slicer's own z-hop: leave it alone
      if (kinds[i] !== "travel") continue;
      if (!flatTravel(i)) return false;
      const [x0, y0, x1, y1] = [posX[i - 1], posY[i - 1], posX[i], posY[i]];
      const len = Math.hypot(x1 - x0, y1 - y0);
      // A wipe move that retracts (E) keeps its second half: the climb ends halfway, so the slicer's
      // wipe line still runs (and retracts) while moving instead of standing at the climb's end.
      const wipeE = inW && parseCmd(lines[i]).params.has("E");
      const use = inW ? (wipeE ? len / 2 : len) : Math.min(RAMP_MM, i === lastTravel ? len / 2 : len);
      const topHere = Math.max(slopeTopBefore[i], purge.floor(x0, y0, x1, y1));
      if (!inW && i !== lastTravel && skipped + len < MIN_RAMP_MM && um(zBefore[i]) + cur >= topHere) {
        skipped += len;
        continue;
      }
      // A wipe that starts with a very short move: that move stays at the printed height, like the wipe itself.
      if (inW && len < MIN_RAMP_MM) continue;
      if (use < (wipeE ? MIN_RAMP_MM / 2 : MIN_RAMP_MM)) return false;
      // Off the wipe, the climb starts where the nozzle printed: only if that is the top of everything printed.
      if (!inW && um(zBefore[i]) + cur < topHere) return false;
      const x = x0 + ((x1 - x0) * use) / len;
      const y = y0 + ((y1 - y0) * use) / len;
      push(i, `SET_GCODE_OFFSET Z_ADJUST=${fmtUm(target - cur)} ${LADDER_TAG} ${note} (climb while moving)`);
      push(i, `G1 X${fmtXY(x)} Y${fmtXY(y)} Z${fmtUm(um(zBefore[i]))}${feedOf(i)} ${LADDER_TAG} climb`);
      inserted++;
      rampMoves++;
      cur = target;
      climbStop = { line: i, x, y, whole: inW };
      return true;
    }
    return false;
  };
  /**
   * Come down to `target` over the last RAMP_MM of the travel (lines
   * firstFree..lastTravel) into the start point of the extrusion at `ci`,
   * instead of plunging there. Only where the end height is at or above
   * everything printed so far (so the whole slope is), with no object label
   * and no Z move between the slope and the extrusion. Returns false when
   * that is not possible (the caller then lowers in place).
   */
  const descend = (firstFree: number, lastTravel: number, ci: number, target: number, note: string): boolean => {
    if (firstFree < 0 || target >= cur) return false;
    for (let i = lastTravel + 1; i < ci; i++) if (zAt[i] === zAt[i] || zAt[i] === -Infinity || labelStarts.has(i) || isEnd(lines[i])) return false;
    const zEnd = zBefore[ci];
    if (!Number.isFinite(zEnd) || um(zEnd) + target < slopeTopBefore[ci]) return false;
    // Walk back along the travel lines.
    const segs: { i: number; x0: number; y0: number; x1: number; y1: number; len: number }[] = [];
    let total = 0;
    for (let i = lastTravel; i >= firstFree && total < RAMP_MM; i--) {
      if (labelStarts.has(i) || isEnd(lines[i])) break;
      // Never over a move that retracts (E, e.g. Orca's wipe): a slope ending at its end would leave
      // that retraction standing in place (council v1.5.3 final round).
      if (kinds[i] === "travel" && parseCmd(lines[i]).params.has("E")) break;
      // Never before the end of the climb (a climb on the wipe uses that whole move).
      if (climbStop && (i < climbStop.line || (i === climbStop.line && climbStop.whole))) break;
      if (kinds[i] !== "travel") {
        if (kinds[i] !== "quiet" || zAt[i] === zAt[i] || zAt[i] === -Infinity) break;
        continue;
      }
      // The last travel may carry the print height itself (the slicer's layer-change travel).
      const lastWithZ = i === lastTravel && absZ[i] === 1 && zAt[i] === zEnd && kinds[i] === "travel" && straight[i] === 1 && [posX[i - 1], posY[i - 1], posX[i], posY[i], zBefore[i]].every(Number.isFinite);
      if (!flatTravel(i) && !lastWithZ) break;
      let x0 = posX[i - 1];
      let y0 = posY[i - 1];
      if (climbStop && climbStop.line === i) {
        x0 = climbStop.x;
        y0 = climbStop.y;
      }
      const len = Math.hypot(posX[i] - x0, posY[i] - y0);
      if (len > 0) segs.unshift({ i, x0, y0, x1: posX[i], y1: posY[i], len });
      total += len;
      if (climbStop && climbStop.line === i) break;
    }
    if (!segs.length || total < MIN_RAMP_MM) return false;
    const rampLen = Math.min(RAMP_MM, total);
    // Trim the first segment so the slope is rampLen long.
    const first = segs[0];
    const cut = total - rampLen;
    const sx = first.x0 + ((first.x1 - first.x0) * cut) / first.len;
    const sy = first.y0 + ((first.y1 - first.y0) * cut) / first.len;
    first.len -= cut;
    const hStart = um(zBefore[first.i]) + cur;
    const hEnd = um(zEnd) + target;
    // Near the purge line, the whole slope must clear it too.
    if (segs.some((sg, k) => hEnd < purge.floor(k === 0 ? sx : sg.x0, k === 0 ? sy : sg.y0, sg.x1, sg.y1))) return false;
    // The slicer's own travel climbs more than the offset comes down (a layer change): not a slope down.
    if (hEnd >= hStart) return false;
    // Heights along the slope; leading pieces too short to come down a whole µm are travelled flat
    // (before the slope starts), so every tagged slope move goes down.
    let done = 0;
    const steps = segs.map((sg, k) => {
      done += sg.len;
      return { sg, h: k === segs.length - 1 ? hEnd : Math.round(hStart + ((hEnd - hStart) * done) / rampLen) };
    });
    let startX = sx;
    let startY = sy;
    let trimmed = cut > 1e-6;
    while (steps.length > 1 && steps[0].h >= hStart) {
      const dropped = steps.shift()!;
      startX = dropped.sg.x1;
      startY = dropped.sg.y1;
      trimmed = true;
    }
    const s0 = steps[0].sg;
    if (trimmed) {
      push(s0.i, `G1 X${fmtXY(startX)} Y${fmtXY(startY)}${feedOf(s0.i)} ${LADDER_TAG} slope start`);
      rampMoves++;
    }
    push(s0.i, `SET_GCODE_OFFSET Z_ADJUST=${fmtUm(target - cur)} ${LADDER_TAG} ${note} (descend while moving)`);
    inserted++;
    for (const { sg, h } of steps) {
      push(sg.i, `G1 X${fmtXY(sg.x1)} Y${fmtXY(sg.y1)} Z${fmtUm(h - target)}${feedOf(sg.i)} ${LADDER_TAG} descend`);
      rampMoves++;
    }
    cur = target;
    return true;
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
    // A short hop at the height just printed, which is the top of everything printed so far (no
    // object label in between): lifting would only add a Z move up and down where it stands.
    if (firstFree >= 0 && prevIsExtrusion && c.value !== OTHER && c.value === cur && c.i < lines.length && kinds[c.i] === "extrude") {
      let len = 0;
      let ok = Number.isFinite(zBefore[firstFree]) && um(zBefore[firstFree]) + cur >= slopeTopBefore[c.i];
      for (let i = prev.i + 1; ok && i < c.i; i++) {
        if (labelStarts.has(i) || isEnd(lines[i]) || zAt[i] === zAt[i] || zAt[i] === -Infinity) ok = false;
        else if (kinds[i] === "travel" && i >= firstFree) {
          if (!flatTravel(i)) ok = false;
          else {
            len += Math.hypot(posX[i] - posX[i - 1], posY[i] - posY[i - 1]);
            if (um(zBefore[firstFree]) + cur < purge.floor(posX[i - 1], posY[i - 1], posX[i], posY[i])) ok = false;
          }
        }
      }
      if (ok && len < SHORT_TRAVEL_MM) travelsClear = true;
    }
    if (firstFree >= 0 && !samePatch && patchSeen && !endDone && !travelsClear) {
      // Lift before the next object's start label if there is one before the
      // travel: if that object is excluded at runtime, Klipper drops the moves
      // of its block (the offset commands still run, only their MOVE is
      // suppressed), so the lift goes before the label to happen with a move
      // the nozzle actually makes.
      if (!climb(prev.i, c.i, lastTravel, lift, "travel lift")) adjust(liftLine(firstFree), lift, "travel lift");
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
      if (!climb(prev.i, c.i, lastTravel, lift, "lift before the end G-code")) adjust(c.i, lift, "lift before the end G-code");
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
      if (patchSeen && !(cur >= 0 && !failSafe && clearsAll(c.i, cur)) && !climb(prev.i, c.i, lastTravel, lift, "lift before non-ladder command")) adjust(liftLine(c.i), lift, "lift before non-ladder command");
    } else {
      const note = c.note ?? (c.seg >= 0 ? `${segments[c.seg].name} offset ${fmtUm(c.value)}` : "base height for non-ladder printing");
      if (!descend(firstFree, lastTravel, c.i, c.value, note)) adjust(at, c.value, note, !!c.note, c.i);
    }
    climbStop = null;
    if (c.seg >= 0) patchSeen = true;
    if (c.i < lines.length && kinds[c.i] === "extrude") lastPrinted = c.value;
    prev = c;
  }

  // Heat soak: before the first extrusion of the file (a purge line or skirt, else the first
  // object), after the start G-code (which heated the bed). Whatever the nozzle oozes meanwhile is
  // wiped off by that first extrusion; in comment format the first label comes before the
  // slicer's retract and travel, so soaking there would leave the nozzle unretracted over the plate.
  let heatSoakTemps: { standby: number; print: number } | null = null;
  if (soak > 0) {
    const first = Math.min(...segments.map((sg) => sg.start));
    // Height the nozzle is known to be at before each line of the start G-code: unknown after any
    // command that may move Z (G28, G29, a macro such as CLEAN_NOZZLE or QUAD_GANTRY_LEVEL),
    // known again after an absolute Z move.
    const NO_MOTION = new Set(["M104", "M109", "M140", "M190", "M300", "M117", "M106", "M107", "M82", "M83", "G90", "G21", "G4", "M73", "M204", "M205", "M220", "M221", "M400", "SET_VELOCITY_LIMIT", "SET_PRESSURE_ADVANCE", "SET_FAN_SPEED", "SET_HEATER_TEMPERATURE", "TEMPERATURE_WAIT"]);
    const knownZ = new Float64Array(first + 1).fill(NaN);
    let kz = NaN;
    for (let i = 0; i < first; i++) {
      knownZ[i] = kz;
      const cmd = parseCmd(lines[i]);
      if (cmd.code === "") continue;
      if (cmd.code === "G0" || cmd.code === "G1" || cmd.code === "G2" || cmd.code === "G3") {
        if (cmd.params.has("Z")) kz = absZ[i] && Number.isFinite(zBefore[i + 1]) ? zBefore[i + 1] : NaN;
      } else if (cmd.code === "G92") {
        if (cmd.params.has("Z")) kz = NaN;
      } else if (!NO_MOTION.has(cmd.code)) kz = NaN;
    }
    knownZ[first] = kz;
    let at = first;
    for (let i = 0; i < first; i++) {
      if (kinds[i] === "extrude") {
        at = i;
        // Before the slicer's moves that lead into it (travel, unretract, E reset, a Z move DOWN from a
        // known height, comments): soaking after them would leave the nozzle 0.2 mm over the plate,
        // primed, for the whole soak. Never back past a Z move up or from an unknown height (after G28
        // the nozzle may rest on the plate), a label, ;LAYER_CHANGE or any other command.
        while (at > 0) {
          const j = at - 1;
          const cmd = parseCmd(lines[j]);
          let lead: boolean;
          if (cmd.code === "") lead = !LAYER_CHANGE.test(lines[j]) && !/^\s*;\s*(printing object|stop printing object)/i.test(lines[j]);
          else if (cmd.code === "M82" || cmd.code === "M83") lead = true;
          else if (cmd.code === "G92") lead = cmd.params.size > 0 && [...cmd.params.keys()].every((k) => k === "E");
          else if ((cmd.code === "G0" || cmd.code === "G1") && kinds[j] !== "extrude") {
            const zFrom = knownZ[j];
            const zTo = zBefore[j + 1];
            lead = !cmd.params.has("Z") || (Number.isFinite(zFrom) && Number.isFinite(zTo) && zFrom >= zTo);
          } else lead = false;
          if (!lead) break;
          at--;
        }
        break;
      }
    }
    // The last nozzle target before the soak: M104/M109 S… (tool 0 or none), or a start
    // macro's parameter (START_PRINT EXTRUDER=210: a command whose name contains START). A heater
    // turned off (S0) after it clears it.
    let print = 0;
    for (let i = 0; i < at; i++) {
      const code = stripComment(lines[i]).trim();
      const cmd = parseCmd(code);
      if (cmd.code === "M104" || cmd.code === "M109") {
        // Parsed like Klipper (M109S190 = M109 S190; no S = S0, the heater off).
        const t = cmd.params.get("T");
        const sv = cmd.params.get("S") ?? 0;
        if (t === undefined || t === 0) {
          if (!Number.isFinite(sv) || sv < 0) throw new Error(`Heat soak: cannot read the nozzle temperature in "${code}"; pass heat_soak_minutes: 0 or fix the start G-code`);
          print = sv;
        }
        continue;
      }
      const name = /^([A-Z_][A-Z0-9_]*)(?=\s|$)/i.exec(code)?.[1] ?? "";
      if (/^SET_HEATER_TEMPERATURE$/i.test(name)) {
        // Klipper's own heater command: HEATER=extruder TARGET=<t> (no TARGET = off).
        if (/(?:^|\s)HEATER=extruder(?=\s|$)/i.test(code)) {
          const tv = /(?:^|\s)TARGET=(\d+(?:\.\d+)?)(?=\s|$)/i.exec(code);
          print = tv ? Number(tv[1]) : 0;
        }
        continue;
      }
      if (!/START/i.test(name)) continue;
      const p = /(?:^|\s)(?:EXTRUDER|EXTRUDER_TEMP|HOTEND|HOTEND_TEMP|NOZZLE|NOZZLE_TEMP)=(\d+(?:\.\d+)?)(?=\s|$)/i.exec(code);
      if (p) print = Number(p[1]);
    }
    if (!(print > 0)) throw new Error("Heat soak: no nozzle temperature (M104/M109 S…, SET_HEATER_TEMPERATURE HEATER=extruder TARGET=…, or EXTRUDER=… on the start macro) before the first extrusion, so the temperature to come back to is unknown; pass heat_soak_minutes: 0 or set the temperature in the start G-code");
    if (print < MIN_PRINT_TEMP || print > MAX_PRINT_TEMP) throw new Error(`Heat soak: the nozzle temperature found before the first extrusion is ${print} °C, outside ${MIN_PRINT_TEMP}–${MAX_PRINT_TEMP} °C; pass heat_soak_minutes: 0 or check the start G-code`);
    const standby = Math.min(Math.round(standbyWanted), Math.round(print));
    heatSoakTemps = { standby, print };
    const list = inserts.get(at) ?? [];
    list.unshift(
      `M117 Ladder heat soak ${soak} min ${LADDER_TAG}`,
      `M104 S${standby} ${LADDER_TAG} heat soak: nozzle at standby (no ooze)`,
      ...Array.from({ length: soak }, (_, k) => `G4 P60000 ${LADDER_TAG} heat soak ${k + 1}/${soak} min`),
      `M109 S${Math.round(print)} ${LADDER_TAG} heat soak done: back to printing temperature`,
    );
    inserts.set(at, list);
  }

  // Header: what was done, and what to do after a cancelled print.
  const head = inserts.get(0) ?? [];
  head.unshift(
    `${LADDER_TAG}: per-patch SET_GCODE_OFFSET Z_ADJUST lines (relative, sum 0)${failSafe ? `; fail-safe: travels between objects ${fmtUm(lift)} mm above the base (${fmtUm(um(hopMm))} mm over the highest offset), patches in ascending offset order` : ""}; the nozzle climbs while moving (on the wipe) and comes down over the last ${RAMP_MM} mm of a travel, where possible (G1 lines tagged climb/descend)${soak > 0 ? `; heat soak ${soak} min before the first extrusion` : ""}. If this print is cancelled, the adjustment in effect stays active: run SET_GCODE_OFFSET Z=<your usual offset> (normally 0) or FIRMWARE_RESTART before the next print. ${endReset >= 0 ? "The adjustment is back to 0 (no move) before the end G-code." : "The end G-code runs at the lift and the final reset is the last line (" + (endCmdFound ? "an absolute Z move below the highest patch's Z + the lift follows the last patch" : "no command follows the last patch") + "): if your end G-code/PRINT_END sets an absolute SET_GCODE_OFFSET Z=, run SET_GCODE_OFFSET Z=<your usual offset> after the print."}`,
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
    heatSoakMinutes: soak,
    heatSoakTemps,
    settingsWarnings: coarse ? [] : ladderSettingsWarnings(lines),
    standstillZMoves: standstill,
    slopeMoves: rampMoves,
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
  const ref = new LineClassifier();
  /** Cumulative Z_ADJUST (Klipper's base position). */
  let cur = 0;
  /** Offset the nozzle is physically at: changes with MOVE=1, or with the next absolute Z move after a change without MOVE. */
  let applied = 0;
  /** A change without MOVE waits for the next absolute Z move (only quiet lines may come first). */
  let pending = false;
  /** Inside a slope down to the next extrusion: only quiet lines, more slope moves and travels that do not move until it. */
  let descending = false;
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
  /** Same for slopes and short hops: without the start G-code's purge line (before the first ;LAYER_CHANGE). */
  let slopeTopUm = -Infinity;
  const purge = new PurgeZone();
  const hasLayerChange = gcode.split("\n").some((l) => LAYER_CHANGE.test(l));
  let layerSeen = false;
  /** Travel since the last extrusion, outside its first wipe, mm. */
  let travelled = 0;
  /** An object label started since the last extrusion: travels there never skip the lift (exclude_object). */
  let labelSinceExtrusion = false;
  /** Physical offset at the first object label since the last extrusion. */
  let curAtLabel = 0;
  let n = 0;
  const fail = (msg: string, l: string) => {
    throw new Error(`Internal check failed: ${msg}: ${l}`);
  };
  const limit = (l: string) => {
    if (cur < -maxUm || cur > Math.max(maxUm, liftUm)) throw new Error(`Cumulative Z_ADJUST would reach ${fmtUm(cur)} mm (limit -${fmtUm(maxUm)}..+${fmtUm(Math.max(maxUm, liftUm))}): ${l}`);
  };
  const all = gcode.split("\n").map((raw) => (raw.endsWith("\r") ? raw.slice(0, -1) : raw));
  for (let li = 0; li < all.length; li++) {
    const l = all[li];
    let tagged = false;
    /** The kind a tagged move says it is (checked against what it does). */
    let slopeLabel = "";
    if (l.includes(LADDER_TAG)) {
      if (l.startsWith(LADDER_TAG)) continue; // header comment
      if (ended) fail("ladder line after the final reset", l);
      // Whole µm only (what this tool writes): finer values would be rounded per line here but summed exactly by Klipper.
      const m = /^SET_GCODE_OFFSET Z_ADJUST=([-+]?\d+\.\d{1,3})( MOVE=1)? ;/.exec(l);
      if (m) {
        const d = um(Number(m[1]));
        if (pending || descending) fail("offset change while another one is still being applied", l);
        if (m[2]) {
          if (d < 0 && !movedAway && applied + d < lastPrinted) fail("nozzle lowered in place below what was just printed (no travel away first)", l);
          cur += d;
          applied += d;
        } else if (/final reset/.test(l)) {
          if (patchSeen && (cur !== liftUm || applied !== liftUm)) fail(`final reset from ${fmtUm(applied)} mm instead of the lift ${fmtUm(liftUm)} mm (the nozzle would stay lower than the ladder's top)`, l);
          cur += d;
          ended = true;
        } else {
          cur += d;
          pending = true;
        }
        limit(l);
        continue;
      }
      if (/^(M104 S\d+|M109 S\d+|G4 P\d+|M117 [^;]*) ;/.test(l)) {
        // Heat soak, before the first patch only.
        if (patchSeen) fail("heat soak line after printing started", l);
        continue;
      }
      // Exactly what the planner writes: a slope start (no Z), a climb or a descend (with Z).
      const g = /^G1 X-?\d+(?:\.\d+)? Y-?\d+(?:\.\d+)?( Z-?\d+\.\d{3})?( F\d+(?:\.\d+)?)? ; klipper-bed-mesh ladder (climb|descend|slope start)$/.exec(l);
      if (!g || (g[3] === "slope start") !== !g[1]) throw new Error(`Malformed ladder line: ${l}`);
      slopeLabel = g[3];
      tagged = true;
    }
    const start = format === "exclude_object" ? EXCL_START.exec(l) : CMT_START.exec(l);
    const isEndLabel = format === "exclude_object" ? EXCL_END.test(l) : CMT_END.test(l);
    if ((start || isEndLabel) && (pending || descending)) fail("object label between an offset change and the move that applies it", l);
    if (start) {
      const key = normalizeLabel(start[1] ?? start[2] ?? start[3]);
      const v = byName.get(key);
      if (!labelSinceExtrusion) curAtLabel = applied;
      labelSinceExtrusion = true;
      if (key === frameKey) inside = null; // the frame prints at 0, like any non-patch extrusion
      else if (v === undefined) fail("unknown object", l);
      else inside = { value: v, occ: ++occ };
    } else if (isEndLabel) {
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
    if (LAYER_CHANGE.test(l)) layerSeen = true;
    const zStart = cls.z;
    const xStart = cls.x;
    const yStart = cls.y;
    // The slicer's own position (its lines only): every extrusion must start where the slicer put it.
    const [refX, refY, refZ] = [ref.x, ref.y, ref.z];
    if (!tagged) ref.classify(l);
    const before = zStart === null ? null : um(zStart) + applied;
    const kind = cls.classify(l);
    if (slopeLabel === "climb") {
      // A climb stands in for the start of the slicer's next move: it starts where the slicer's lines
      // put the nozzle, ends on that move's line (no further than its end) at the slicer's own Z, so
      // the travel after it runs at that Z + the lift.
      if (refZ === null || cls.z === null || Math.abs(cls.z - refZ) > 0.0005) fail(`climb ends at Z${cls.z}, not at the slicer's Z${refZ} (the travel after it would run below the lift)`, l);
      const next = all.slice(li + 1).find((q) => !q.includes(LADDER_TAG) || q.startsWith(LADDER_TAG)) ?? "";
      const nc = parseCmd(next);
      const ok = (v: number | null): v is number => v !== null && Number.isFinite(v);
      if (!ok(refX) || !ok(refY) || !ok(xStart) || !ok(yStart) || Math.hypot(xStart - refX, yStart - refY) > 0.0005 || (nc.code !== "G0" && nc.code !== "G1") || !(nc.params.has("X") || nc.params.has("Y"))) fail("climb not on the slicer's next move", l);
      const bx = nc.params.get("X") ?? refX!;
      const by = nc.params.get("Y") ?? refY!;
      const [ax, ay, px, py] = [refX!, refY!, cls.x!, cls.y!];
      const len = Math.hypot(bx - ax, by - ay);
      const along = len > 0 ? ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len : 0;
      const across = len > 0 ? Math.abs((px - ax) * (by - ay) - (py - ay) * (bx - ax)) / len : Math.hypot(px - ax, py - ay);
      if (along < -0.0005 || along > len + 0.0005 || across > 0.0005) fail("climb leaves the slicer's next move", l);
    }
    if (kind === "extrude") {
      const off = (a: number | null, b: number | null) => (a === null) !== (b === null) || (a !== null && b !== null && Math.abs(a - b) > 0.0005);
      if (off(xStart, refX) || off(yStart, refY) || off(zStart, refZ)) fail(`extrusion starts at X${xStart} Y${yStart} Z${zStart}, the slicer's lines put it at X${refX} Y${refY} Z${refZ}`, l);
    }
    const pendingBefore = pending;
    if (pending) {
      // An extrusion never applies an offset change: it would print on a slant.
      if (kind === "extrude") fail("offset change without MOVE applied by an extrusion (it would print on a slant)", l);
      if (cls.zAbs) {
        applied = cur;
        pending = false;
      } else if (kind !== "quiet" || cls.zSet) fail("offset change without MOVE not applied by an absolute Z move before the nozzle moves", l);
    } else if (cls.zAbs) applied = cur;
    const after = cls.z === null ? null : um(cls.z) + applied;
    /** Lowest physical point of the move (a move with X/Y slants from where it starts). */
    const low = after === null ? null : movesXY(l) ? (before === null ? null : Math.min(before, after)) : after;
    const clears = () => low !== null && low >= patchTopUm + clearMarginUm(offsetLiftUm) && low >= otherTopUm;
    const onTop = () =>
      low !== null && low >= slopeTopUm && low >= purge.floor(xStart ?? NaN, yStart ?? NaN, cls.x ?? NaN, cls.y ?? NaN);
    if (ended) {
      // Offset back to 0 without a move: only an absolute Z move applies it,
      // and none may go below the ladder's top at the lift.
      if (kind === "extrude") fail("extrusion after the final reset", l);
      if (cls.zSet && (cls.z === null || um(cls.z) < (topUm ?? um(layout.params.layerHeight) + liftUm))) fail("Z move below the ladder's top after the final reset", l);
      continue;
    }
    if (tagged && !(kind === "travel" && cls.straightAbs)) fail("ladder slope line is not a straight travel", l);
    if (descending && kind !== "extrude") {
      if (tagged && cls.zSet) {
        if (after === null || before === null || after > before || !onTop()) fail("slope below what was printed", l);
        continue;
      }
      const still = xStart !== null && yStart !== null && cls.x !== null && cls.y !== null && Math.hypot(cls.x - xStart, cls.y - yStart) <= 0.002 && before === after;
      if (kind === "quiet" && !cls.zSet) continue;
      if (kind === "travel" && still) continue;
      fail("the slope down does not end at the start of the next extrusion", l);
    }
    if (kind === "extrude") labelSinceExtrusion = false;
    // An extrusion's top is the higher end of its line.
    const zHigh = cls.z === null ? null : Math.max(cls.z, zStart ?? cls.z);
    if (kind === "extrude" && zHigh !== null) {
      if (inside) patchTopUm = Math.max(patchTopUm, um(zHigh) + inside.value);
      else otherTopUm = Math.max(otherTopUm, um(zHigh));
      if (inside || layerSeen || !hasLayerChange) slopeTopUm = Math.max(slopeTopUm, um(zHigh) + (inside ? inside.value : 0));
      else purge.add(xStart, yStart, cls.x, cls.y, um(zHigh) + applied, l);
    }
    if (kind === "extrude") {
      travelled = 0;
      // Physical top: a patch at up to its Z + the lift, anything else at its Z.
      if (zHigh !== null) topUm = Math.max(topUm ?? -Infinity, um(zHigh) + (inside ? liftUm : 0));
      n++;
      descending = false;
      const want = inside ? inside.value : 0;
      if (applied !== want || cur !== want) fail(`extrusion at ${fmtUm(applied)} mm instead of ${fmtUm(want)} mm`, l);
      last = { value: want, occ: inside ? inside.occ : -1, extrusion: true };
      if (inside) patchSeen = true;
      wipeOpen = true;
      wipe1Open = true;
      movedAway = false;
      lastPrinted = want;
    } else if (kind === "other") {
      if (applied !== cur) fail("command while an offset change is not applied", l);
      const want = patchSeen ? liftUm : 0;
      // A command where the nozzle clears everything printed so far may run lower than the lift.
      const skipped = patchSeen && applied >= 0 && clears();
      if (applied !== want && !skipped) fail(`command at ${fmtUm(applied)} mm instead of ${fmtUm(want)} mm`, l);
      if (patchSeen && !skipped && labelSinceExtrusion && curAtLabel !== liftUm) fail(`lift for this command after an object label, not before it (${fmtUm(curAtLabel)} mm at the label; an excluded object would not move)`, l);
      last = { value: want, occ: -1, extrusion: false };
      wipeOpen = false; // a command does not move the nozzle: wipe1Open stays
    } else if (kind === "quiet") {
      // A Z-only move that applies a lowering where the nozzle stands.
      if (cls.zSet && !movedAway && before !== null && after !== null && after < before && applied < lastPrinted) fail("nozzle lowered in place below what was just printed (no travel away first)", l);
    } else if (kind === "travel") {
      if (slopeLabel === "climb" && !(after !== null && before !== null && after > before)) fail("climb that does not go up", l);
      if (slopeLabel === "descend" && !(pendingBefore || descending)) fail("descend move outside a slope down", l);
      if (tagged && cls.zSet && before !== null && after !== null && after !== before) {
        if ((after > before) !== (slopeLabel === "climb")) fail(`tagged ${slopeLabel} move goes ${after > before ? "up" : "down"}`, l);
        if (after > before) {
          // Climb: in the first wipe right after an extrusion (over what was just printed), or
          // starting at or above everything printed so far, before any object label; it ends at the lift.
          const fromWipe = wipeOpen && inWipe && before - um(zStart!) === last.value;
          // It ends at the slicer's own height there, so the travel after it runs at that height + the lift.
          if (!(fromWipe || onTop()) || labelSinceExtrusion || applied !== liftUm) fail(`climb not from the height just printed up to the lift (${before} -> ${after}, ${applied}, ${labelSinceExtrusion})`, l);
          if (!(wipe1Open && inWipe)) {
            movedAway = true;
            wipe1Open = false;
          }
          continue;
        }
        // Descent: the whole slope at or above everything printed so far, then straight into the next extrusion.
        if (!onTop()) fail("slope below what was printed", l);
        movedAway = true;
        wipe1Open = false;
        wipeOpen = false;
        descending = true;
        continue;
      }
      // The first wipe ends over what was just printed: it never counts as moving away.
      if (!(wipe1Open && inWipe)) {
        movedAway = true;
        wipe1Open = false;
      }
      if (wipeOpen && inWipe) {
        // At the height just printed, or already lifted (never lower).
        if (applied !== last.value && applied !== liftUm) fail(`wipe at ${fmtUm(applied)} mm instead of ${fmtUm(last.value)} mm`, l);
        continue;
      }
      wipeOpen = false;
      if (xStart !== null && yStart !== null && cls.x !== null && cls.y !== null) travelled += Math.hypot(cls.x - xStart, cls.y - yStart);
      else travelled = Infinity;
      // A short hop at the height just printed, at the top of everything printed, no label since.
      if (last.extrusion && !labelSinceExtrusion && travelled < SHORT_TRAVEL_MM && applied === last.value && onTop()) continue;
      const inPatch = inside !== null && last.occ === inside.occ;
      if (inPatch) {
        if (applied !== inside!.value && applied !== liftUm) fail(`travel inside a patch at ${fmtUm(applied)} mm`, l);
      } else if (patchSeen && labelSinceExtrusion && curAtLabel !== liftUm) {
        fail(`travel after an object label lifted only inside it (${fmtUm(curAtLabel)} mm at the label; an excluded object's moves are dropped)`, l);
      } else if (patchSeen && applied !== liftUm && (labelSinceExtrusion || !clears())) fail(`travel between patches at ${fmtUm(applied)} mm instead of the lift ${fmtUm(liftUm)} mm (and below what was printed)`, l);
    }
  }
  if (pending || descending) throw new Error("Internal check failed: the file ends inside an offset change");
  if (cur !== 0) throw new Error(`Cumulative Z_ADJUST does not return to 0 (ends at ${fmtUm(cur)} mm)`);
  return n;
}

/** Sum (µm) of every Z_ADJUST we inserted; 0 for a correctly prepared file. */
export function verifyLadderOffsets(gcode: string): number {
  let sum = 0;
  for (const l of gcode.split("\n")) {
    if (!l.includes(LADDER_TAG) || l.startsWith(LADDER_TAG)) continue;
    if (/^(G1 |M104 |M109 |G4 |M117 )/.test(l)) continue; // slopes and heat soak
    const m = /^SET_GCODE_OFFSET Z_ADJUST=([-+]?\d+\.\d{1,3})(?=\s|$)/.exec(l);
    if (!m) throw new Error(`Malformed ladder line: ${l}`);
    sum += um(Number(m[1]));
  }
  return sum;
}

/**
 * Compare the slicer's config block (`; key = value` after `; CONFIG_BLOCK_START`, OrcaSlicer) with
 * the ladder's project settings. A filament key without a per-filament override ("nil" or absent)
 * takes the printer's value (the same key without "filament_").
 */
export function ladderSettingsWarnings(lines: string[]): string[] {
  const start = lines.findIndex((l) => /^;\s*CONFIG_BLOCK_START/.test(l));
  if (start < 0) return [];
  const cfg = new Map<string, string>();
  for (let i = start + 1; i < lines.length; i++) {
    if (/^;\s*CONFIG_BLOCK_END/.test(lines[i])) break;
    const m = /^;\s*([a-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(lines[i]);
    if (m) cfg.set(m[1], m[2]);
  }
  const out: string[] = [];
  const unset = (v: string | undefined) => v === undefined || v === "" || v === "nil";
  for (const [k, want] of Object.entries(LADDER_PROJECT_SETTINGS.process)) {
    const got = cfg.get(k);
    if (got !== undefined && got !== want) out.push(`${k} = ${got} (want ${want})`);
  }
  for (const [k, want] of Object.entries(LADDER_PROJECT_SETTINGS.filament)) {
    // Per-extruder lists ("5,5"): the ladder uses one filament, the first.
    let got = cfg.get(k)?.split(",")[0];
    if (unset(got)) got = cfg.get(k.replace(/^filament_/, ""))?.split(",")[0];
    if (got !== undefined && got !== want) out.push(`${k} = ${got} (want ${want})`);
  }
  return out;
}
