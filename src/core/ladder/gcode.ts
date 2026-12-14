/**
 * Inject per-patch Z offsets into sliced ladder G-code (pure, no I/O).
 *
 * The slicer labels every object: Klipper `EXCLUDE_OBJECT_START NAME=…` /
 * `EXCLUDE_OBJECT_END` (OrcaSlicer "Exclude objects"), or Orca's comment
 * markers `; printing object <name> id:N copy M` / `; stop printing object …`
 * (OrcaSlicer "Label objects", the fallback). All Z changes are relative
 * `SET_GCODE_OFFSET Z_ADJUST=<delta> MOVE=1`, so a base offset set by the user
 * or a macro is preserved. With `cur` = the ladder offset currently applied:
 *
 *   - APPLY  `Z_ADJUST=<offset − cur>` after the travel to the patch's first
 *     extrusion (so the retract/wipe/travel before it are not lowered);
 *   - LIFT   `Z_ADJUST=<lift − cur>` after the patch's end marker and its
 *     trailing retract + wipe (the wipe runs over the patch itself, at the
 *     patch's height). lift = max(0, largest offset): travel between patches
 *     never runs below the top of a patch printed higher than the base;
 *   - RESET  `Z_ADJUST=<−cur>` before anything that is not a patch, travel,
 *     retract or comment (a brim, the end macro, any other command) — after the
 *     travel to it, like APPLY.
 *
 * So every extrusion outside the patches (purge line, skirt, brim, macros)
 * runs at the base offset, and the cumulative Z_ADJUST is exactly 0 at the end.
 * Every inserted line ends with LADDER_TAG; removing those lines must give back
 * the input byte for byte, and the result is re-simulated line by line before
 * it is returned.
 */
import { LADDER_MAX_OFFSET, parsePatchName, type LadderLayout } from "./layout";

export const LADDER_TAG = "; klipper-bed-mesh ladder";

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
}

const EXCL_START = /^\s*EXCLUDE_OBJECT_START\s+NAME=(?:"([^"]*)"|'([^']*)'|(\S+))/i;
const EXCL_END = /^\s*EXCLUDE_OBJECT_END\b/i;
const CMT_START = /^;\s*printing object (\S+)(?: id:\d+)?(?: copy \d+)?\s*$/;
const CMT_END = /^;\s*stop printing object (\S+)(?: id:\d+)?(?: copy \d+)?\s*$/;
const MOVE = /^\s*G[0-3](?=[\s;]|$)/i;

function stripComment(line: string) {
  const i = line.indexOf(";");
  return (i >= 0 ? line.slice(0, i) : line).trim();
}

function param(cmd: string, letter: string): number | null {
  const m = new RegExp(`(?:^|\\s)${letter}([-+]?[0-9]*\\.?[0-9]+)`, "i").exec(cmd);
  return m ? Number(m[1]) : null;
}

function isMove(line: string) {
  return MOVE.test(line);
}
/** A G0-G3 that moves in X/Y and extrudes (E > 0). */
function isExtrusion(line: string) {
  if (!isMove(line)) return false;
  const c = stripComment(line);
  const e = param(c, "E");
  return e !== null && e > 0 && (param(c, "X") !== null || param(c, "Y") !== null);
}
/** A G0-G3 that moves in X/Y without extruding (travel or wipe). */
function isTravel(line: string) {
  if (!isMove(line)) return false;
  const c = stripComment(line);
  const e = param(c, "E");
  return (e === null || e <= 0) && (param(c, "X") !== null || param(c, "Y") !== null);
}
/** Retract/unretract, feed-rate-only moves, accel changes: harmless between a strip's end and the reset. */
function isQuietLine(line: string) {
  const c = stripComment(line);
  if (c === "") return true;
  if (isMove(line)) {
    return param(c, "X") === null && param(c, "Y") === null && param(c, "Z") === null;
  }
  return /^(SET_VELOCITY_LIMIT|M204|M73)\b/i.test(c);
}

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
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let startName: string | null = null;
    let isEnd = false;
    let endName: string | null = null;
    if (format === "exclude_object") {
      const m = EXCL_START.exec(l);
      if (m) startName = m[1] ?? m[2] ?? m[3];
      else if (EXCL_END.test(l)) {
        isEnd = true;
        const n = /NAME=(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(l);
        endName = n ? (n[1] ?? n[2] ?? n[3]) : null;
      }
    } else {
      const m = CMT_START.exec(l);
      if (m) startName = m[1];
      else {
        const e = CMT_END.exec(l);
        if (e) {
          isEnd = true;
          endName = e[1];
        }
      }
    }
    if (startName !== null) {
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
export function prepareLadderGcode(gcode: string, layout: LadderLayout): PrepareResult {
  if (gcode.includes(LADDER_TAG)) throw new Error("This G-code already has ladder offsets injected; use the slicer's original output");
  const eol = gcode.includes("\r\n") ? "\r\n" : "\n";
  const lines = gcode.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const { format, segments } = findSegments(lines);
  if (!segments.length) {
    throw new Error(
      "No object labels found. In OrcaSlicer enable 'Label objects' (Process > Others) or 'Exclude objects' for this project, then slice again.",
    );
  }

  const byName = new Map(layout.patches.map((s) => [s.name.toUpperCase(), s]));
  const unknown = [...new Set(segments.map((s) => s.name).filter((n) => !byName.has(normalizeLabel(n))))];
  if (unknown.length) {
    throw new Error(`Unknown object(s) in G-code (not in the ladder layout): ${unknown.slice(0, 10).join(", ")}${unknown.length > 10 ? ", …" : ""}`);
  }
  const counts = new Map<string, number>();
  for (const s of segments) counts.set(normalizeLabel(s.name), (counts.get(normalizeLabel(s.name)) ?? 0) + 1);
  const missing = layout.patches.filter((s) => !counts.has(s.name.toUpperCase())).map((s) => s.name);
  if (missing.length) {
    throw new Error(
      `Layout does not match the G-code: ${missing.length} patch(es) were not printed (${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", …" : ""}). Slice the unmodified ladder 3MF.`,
    );
  }
  for (const s of layout.patches) {
    const decoded = parsePatchName(s.name);
    if (!decoded || decoded.zx !== s.zx || decoded.zy !== s.zy || decoded.i !== s.i || decoded.j !== s.j || um(decoded.offset) !== um(s.offset)) {
      throw new Error(`Layout patch "${s.name}" does not match its zone/position/offset`);
    }
    if (Math.abs(s.offset) > LADDER_MAX_OFFSET + 1e-9) throw new Error(`Patch ${s.name}: |offset| ${s.offset} exceeds ${LADDER_MAX_OFFSET} mm`);
  }
  const lift = Math.max(0, ...layout.patches.map((p) => um(p.offset)));

  // Insertion points: line index -> lines to insert BEFORE that index (in order).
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
  /** Index after the last travel move in [from, to) (or `from`). */
  const afterLastTravel = (from: number, to: number) => {
    let at = from;
    for (let i = from; i < to; i++) if (isTravel(lines[i])) at = i + 1;
    return at;
  };

  segments.forEach((seg, idx) => {
    const patch = byName.get(normalizeLabel(seg.name))!;
    const target = um(patch.offset);
    let first = -1;
    for (let i = seg.start + 1; i < seg.end; i++) {
      if (isExtrusion(lines[i])) {
        first = i;
        break;
      }
    }
    if (first < 0) throw new Error(`Object "${seg.name}" (line ${seg.start + 1}) has no extrusion`);
    adjust(afterLastTravel(seg.start + 1, first), target, `${patch.name} offset ${fmtUm(target)}`, true);

    // After the end marker: skip the trailing retract + wipe, then lift for travel.
    const limit = idx + 1 < segments.length ? segments[idx + 1].start : lines.length;
    let j = seg.end + 1;
    let inWipe = false;
    while (j < limit) {
      const l = lines[j];
      if (/^;\s*WIPE_START/.test(l)) inWipe = true;
      else if (/^;\s*WIPE_END/.test(l)) inWipe = false;
      else if (inWipe && (isTravel(l) || isQuietLine(l))) {
        /* wipe move over the patch just printed */
      } else if (!isQuietLine(l) || inWipe) break;
      j++;
    }
    adjust(j, lift, lift ? `travel lift after ${patch.name}` : `reset after ${patch.name}`);

    // Back to the base before anything that is not travel between patches.
    for (let i = j; i < limit && cur !== 0; i++) {
      const l = lines[i];
      if (isTravel(l) || isQuietLine(l)) continue;
      // An extrusion: lower after the travel to it. Anything else: right before it.
      adjust(isExtrusion(l) ? afterLastTravel(j, i) : i, 0, `reset before non-ladder G-code`);
    }
    if (idx === segments.length - 1 && cur !== 0) adjust(lines.length, 0, "final reset");
  });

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
  checkSimulation(result, layout, format, lift);

  const objects = layout.patches.map((s) => ({ name: s.name, offset: s.offset, segments: counts.get(s.name.toUpperCase()) ?? 0 }));
  return { gcode: result, format, objects, inserted, lift: lift / 1000, maxAbsOffset: Math.max(lift, ...layout.patches.map((p) => Math.abs(um(p.offset)))) / 1000 };
}

/**
 * Re-read prepared G-code and check: cumulative offset ends at 0 and never
 * exceeds the limit; every extrusion inside a patch runs at that patch's
 * offset; every extrusion outside the patches runs at 0.
 */
export function checkSimulation(gcode: string, layout: LadderLayout, format: LabelFormat, liftUm?: number) {
  const byName = new Map(layout.patches.map((s) => [s.name.toUpperCase(), um(s.offset)]));
  const maxUm = um(LADDER_MAX_OFFSET);
  let cur = 0;
  let inside: number | null = null;
  let n = 0;
  for (const raw of gcode.split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (l.includes(LADDER_TAG)) {
      const m = /Z_ADJUST=([-+]?\d+\.\d+)/.exec(l);
      if (!m) throw new Error(`Malformed ladder line: ${l}`);
      cur += um(Number(m[1]));
      if (Math.abs(cur) > maxUm) throw new Error(`Cumulative Z_ADJUST would reach ${fmtUm(cur)} mm (limit ±${LADDER_MAX_OFFSET})`);
      continue;
    }
    const start = format === "exclude_object" ? EXCL_START.exec(l) : CMT_START.exec(l);
    if (start) {
      inside = byName.get(normalizeLabel(start[1] ?? start[2] ?? start[3])) ?? null;
      continue;
    }
    if (format === "exclude_object" ? EXCL_END.test(l) : CMT_END.test(l)) {
      inside = null;
      continue;
    }
    if (!isExtrusion(l)) continue;
    n++;
    const want = inside ?? 0;
    if (cur !== want) throw new Error(`Internal check failed: extrusion at ${fmtUm(cur)} mm instead of ${fmtUm(want)} mm: ${l}`);
  }
  if (cur !== 0) throw new Error(`Cumulative Z_ADJUST does not return to 0 (ends at ${fmtUm(cur)} mm)`);
  if (liftUm !== undefined && liftUm > maxUm) throw new Error("lift exceeds the limit");
  return n;
}

/** Sum (µm) of every Z_ADJUST we inserted; 0 for a correctly prepared file. */
export function verifyLadderOffsets(gcode: string): number {
  let sum = 0;
  for (const l of gcode.split("\n")) {
    if (!l.includes(LADDER_TAG)) continue;
    const m = /Z_ADJUST=([-+]?\d+\.\d+)/.exec(l);
    if (!m) throw new Error(`Malformed ladder line: ${l}`);
    sum += um(Number(m[1]));
  }
  return sum;
}
