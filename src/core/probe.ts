/**
 * Probe pre-step (pure, no I/O): the printer's own probe (on the Vyper a strain
 * gauge on the nozzle) fixes the global Z offset and the coarse bed shape
 * before the fine ladder, so the ladder only has to correct ~±0.06 mm.
 *
 *   planProbe      -> probe points (default 5×5 inside the mesh bounds, keep-outs
 *                     avoided) and the exact Klipper commands the AGENT sends
 *                     (gate first: PROBE_ACCURACY at the centre). Nothing here
 *                     talks to a printer.
 *   parseProbeLog  -> points and gate stats from Klipper's console replies.
 *   mergeProbe     -> gate check, then per point r = probe − offset − mesh(x, y):
 *                     the mean of r is the global error (a position_endstop
 *                     change), a low-order surface (constant / plane / quadratic,
 *                     each step kept only when an F-test at 1% says it is more
 *                     than noise) is the shape correction, clamped to ±0.10.
 *   calibrateOffset-> probe − mesh at points of a TRUSTED mesh (just after a
 *                     ladder pass): the probe↔mesh offset (trigger overtravel).
 *
 * Sign convention (as everywhere in this tool): a positive correction raises
 * the nozzle; positionEndstopDelta = −correction (raising position_endstop
 * lowers the nozzle). r > 0: the probe triggers higher than the mesh expects
 * (bed higher / nozzle lower than assumed: too close) -> raise by r.
 *
 * Why the relation probe = mesh + offset survives position_endstop edits: a
 * change of d moves every reported Z (probe) by +d and the right mesh by +d.
 * It does NOT survive a different probe trigger (hot nozzle, plastic on the
 * nozzle: the gate), a different bed temperature, or a changed probe setup.
 *
 * Measured on the Vyper 2026-12-17 (clean, cold nozzle, bed 60 °C): gate range
 * 0.0375 / stdev 0.011 (10 samples); probe = mesh − 0.309 ± 0.043 at 6 points
 * (tests/fixtures/probe-vyper-20261217.json). One session only.
 */
import type { BedMesh } from "@/types/mesh";
import { serializeMesh } from "@/utils/meshParser";

export interface XY {
  x: number;
  y: number;
}
export interface ProbePoint extends XY {
  z: number;
}
export interface KeepOut {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** PROBE_ACCURACY statistics. */
export interface ProbeGate {
  range: number;
  stdev: number;
  samples?: number;
  average?: number;
}

/**
 * Gate defaults. With 10 samples the expected range is ~3.1 standard deviations, so a stdev limit of
 * 0.015 goes with a range of ~0.046; 0.03 would refuse the clean 2026-12-17 run (range 0.0375, stdev
 * 0.011). A dirty nozzle gave a range of 2.37.
 */
export const PROBE_GATE_MAX_RANGE = 0.045;
export const PROBE_GATE_MAX_STDEV = 0.015;
export const PROBE_GATE_SAMPLES = 10;
/** Per-point shape correction clamp, mm. */
export const PROBE_MAX_SHAPE = 0.1;
/** A new offset calibration further than this from the printer's history is flagged, mm. */
export const PROBE_DRIFT_WARN = 0.03;
/** A global correction beyond this is refused (stale or wrong offset? run the coarse test), mm. */
export const PROBE_MAX_GLOBAL = 0.25;
/** The 2026-12-17 Vyper calibration (probe − mesh at 6 points); seed for that printer's history only. */
export const VYPER_SEED_OFFSET = -0.309;

const r3 = (v: number) => {
  const o = Math.round(v * 1000) / 1000;
  return o === 0 ? 0 : o;
};
const r4 = (v: number) => {
  const o = Math.round(v * 10000) / 10000;
  return o === 0 ? 0 : o;
};

/* ------------------------------------------------------------------ plan */

export interface ProbePlanInput {
  bedX: number;
  bedY: number;
  /** Mesh bounds (mesh_min / mesh_max). */
  meshMin: XY;
  meshMax: XY;
  /** Probe grid (default 5×5). */
  countX?: number;
  countY?: number;
  /** Inset from the mesh bounds, mm (default 10). */
  inset?: number;
  /** Rectangles to stay out of (clips, a printed sheet, a damaged spot), bed mm. */
  keepOut?: KeepOut[];
  /** Bed temperature to wait for (M190), °C; omitted: the agent heats the bed itself. */
  bedTemp?: number;
  /** Mesh profile to load again at the end (default "auto"). */
  profile?: string;
  /** Safe Z for moves between points, mm (default 5). */
  liftZ?: number;
}

export interface ProbePlan {
  gate: XY;
  points: XY[];
  /** Grid points moved off a keep-out (from -> to) or dropped (no free spot nearby). */
  moved: { from: XY; to: XY }[];
  dropped: XY[];
  commands: string[];
  /** The commands as one script, one per line. */
  script: string;
  notes: string[];
}

const KEEP_OUT_MARGIN = 3;

export function planProbe(input: ProbePlanInput): ProbePlan {
  const { bedX, bedY, meshMin, meshMax } = input;
  const nx = input.countX ?? 5;
  const ny = input.countY ?? 5;
  const inset = input.inset ?? 10;
  const liftZ = input.liftZ ?? 5;
  const profile = input.profile ?? "auto";
  const finite = (v: number) => typeof v === "number" && Number.isFinite(v);
  if (![bedX, bedY, meshMin.x, meshMin.y, meshMax.x, meshMax.y, inset, liftZ].every(finite)) throw new Error("Bed size, mesh bounds, inset and liftZ must be numbers");
  if (bedX <= 0 || bedY <= 0) throw new Error("Bed size must be positive");
  if (!(meshMin.x >= 0 && meshMin.y >= 0 && meshMax.x <= bedX && meshMax.y <= bedY && meshMax.x > meshMin.x && meshMax.y > meshMin.y))
    throw new Error("Mesh bounds must lie on the bed, min < max");
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 2 || ny < 2 || nx > 9 || ny > 9) throw new Error("countX/countY must be integers 2..9");
  if (inset < 0 || 2 * inset >= Math.min(meshMax.x - meshMin.x, meshMax.y - meshMin.y)) throw new Error("inset leaves no room inside the mesh bounds");
  if (liftZ < 2 || liftZ > 20) throw new Error("liftZ must be 2..20 mm");
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(profile)) throw new Error("profile must be letters, digits, '_' or '-'");
  if (input.bedTemp !== undefined && (!finite(input.bedTemp) || input.bedTemp < 0 || input.bedTemp > 120)) throw new Error("bedTemp must be 0..120 °C");
  const keepOut = (input.keepOut ?? []).map((k) => {
    if (![k.x0, k.y0, k.x1, k.y1].every(finite) || k.x1 <= k.x0 || k.y1 <= k.y0) throw new Error("keepOut rectangles need x0 < x1, y0 < y1");
    return k;
  });
  const lo = { x: meshMin.x + inset, y: meshMin.y + inset };
  const hi = { x: meshMax.x - inset, y: meshMax.y - inset };
  const blocked = (p: XY) => keepOut.some((k) => p.x > k.x0 - KEEP_OUT_MARGIN && p.x < k.x1 + KEEP_OUT_MARGIN && p.y > k.y0 - KEEP_OUT_MARGIN && p.y < k.y1 + KEEP_OUT_MARGIN);
  const inBounds = (p: XY) => p.x >= lo.x - 1e-9 && p.x <= hi.x + 1e-9 && p.y >= lo.y - 1e-9 && p.y <= hi.y + 1e-9;
  const sx = (hi.x - lo.x) / (nx - 1);
  const sy = (hi.y - lo.y) / (ny - 1);
  /** Nearest free spot within half a grid step (so the grid keeps its shape), or null. */
  const free = (p: XY): XY | null => {
    if (!blocked(p)) return p;
    const maxR = Math.min(sx, sy) / 2;
    for (let r = 1; r <= maxR; r += 1) {
      let best: XY | null = null;
      for (let a = 0; a < 32; a++) {
        const q = { x: p.x + r * Math.cos((a * Math.PI) / 16), y: p.y + r * Math.sin((a * Math.PI) / 16) };
        if (inBounds(q) && !blocked(q)) {
          best = q;
          break;
        }
      }
      if (best) {
        const q = { x: Math.round(best.x * 10) / 10, y: Math.round(best.y * 10) / 10 };
        if (inBounds(q) && !blocked(q)) return q;
      }
    }
    return null;
  };
  const moved: ProbePlan["moved"] = [];
  const dropped: XY[] = [];
  const points: XY[] = [];
  // Serpentine from the front-left: short travels.
  for (let j = 0; j < ny; j++)
    for (let k = 0; k < nx; k++) {
      const i = j % 2 === 0 ? k : nx - 1 - k;
      const clampR = (v: number, a: number, b: number) => Math.min(b, Math.max(a, Math.round(v * 10) / 10));
      const p = { x: clampR(lo.x + i * sx, Math.ceil(lo.x * 10) / 10, Math.floor(hi.x * 10) / 10), y: clampR(lo.y + j * sy, Math.ceil(lo.y * 10) / 10, Math.floor(hi.y * 10) / 10) };
      const q = free(p);
      if (!q) dropped.push(p);
      else {
        if (q !== p) moved.push({ from: p, to: q });
        points.push(q);
      }
    }
  if (points.length < 4) throw new Error(`Only ${points.length} probe points are left outside the keep-out areas; at least 4 are needed`);
  const centre = { x: Math.round(((lo.x + hi.x) / 2) * 10) / 10, y: Math.round(((lo.y + hi.y) / 2) * 10) / 10 };
  const gate = free(centre) ?? points.reduce((a, b) => (Math.hypot(a.x - centre.x, a.y - centre.y) <= Math.hypot(b.x - centre.x, b.y - centre.y) ? a : b));
  const f = (v: number) => v.toFixed(1);
  const commands = [
    ...(input.bedTemp !== undefined ? [`M190 S${Math.round(input.bedTemp)}`] : []),
    "G28",
    "BED_MESH_CLEAR",
    "G90",
    `G1 Z${liftZ} F600`,
    `G1 X${f(gate.x)} Y${f(gate.y)} F6000`,
    `PROBE_ACCURACY SAMPLES=${PROBE_GATE_SAMPLES}`,
    `G1 Z${liftZ} F600`,
  ];
  for (const p of points) commands.push(`G1 X${f(p.x)} Y${f(p.y)} F6000`, "PROBE", `G1 Z${liftZ} F600`);
  commands.push(`BED_MESH_PROFILE LOAD=${profile}`);
  const notes = [
    "The nozzle must be CLEAN (no plastic: a blob gave a 2.37 mm range) and COLD; the bed at its printing temperature, the bed empty.",
    `Send the commands in order; stop after PROBE_ACCURACY when its range > ${PROBE_GATE_MAX_RANGE} or standard deviation > ${PROBE_GATE_MAX_STDEV}: send the last command (BED_MESH_PROFILE LOAD) anyway, clean the nozzle and start again.`,
    "Assumes a NOZZLE probe (strain gauge, no x/y offset): Klipper's reported X,Y are taken as the probed spot.",
    "Collect the console lines (\"probe at X,Y is z=Z\" and \"probe accuracy results: …\") and pass them to merge_probe; nothing is sent to the printer by this tool.",
    "BED_MESH_CLEAR is needed so the probe reads the raw bed; the last command loads the mesh profile again.",
  ];
  if (moved.length) notes.push(`${moved.length} point(s) moved off keep-out areas`);
  if (dropped.length) notes.push(`${dropped.length} point(s) dropped (no free spot within half a grid step)`);
  return { gate, points, moved, dropped, commands, script: commands.join("\n"), notes };
}

/* ------------------------------------------------------------- parse log */

export interface ParsedProbeLog {
  /** PROBE readings after the last gate (repeats at one X,Y merged by median). */
  points: ProbePoint[];
  /** The last PROBE_ACCURACY result (null: none in the text). */
  gate: ProbeGate | null;
  /** Every PROBE_ACCURACY result, in order. */
  gates: ProbeGate[];
  /** PROBE readings dropped because a later gate followed them (an earlier attempt). */
  discarded: number;
  /** The text was newest-first (as Mainsail lists it) and was read in reverse. */
  reversed: boolean;
  problems: string[];
}

const NUM = "(-?\\d+(?:\\.\\d+)?)";
const RE_AT = new RegExp(`probe at ${NUM}\\s*,\\s*${NUM} is z=${NUM}`);
const RE_HEAD = /PROBE_ACCURACY at X:\s*-?[\d.]+ Y:\s*-?[\d.]+ Z:\s*-?[\d.]+(?: \(samples=(\d+))?/;
const RE_RES = new RegExp(`probe accuracy results: maximum ${NUM}, minimum ${NUM}, range ${NUM}, average ${NUM}, median ${NUM}, standard deviation ${NUM}`);

/** Median z per X,Y (rounded to 0.01 mm), in first-seen order: [probe] samples > 1 or repeated PROBEs. */
export function mergeRepeats(points: ProbePoint[]): { points: ProbePoint[]; repeats: number } {
  const groups = new Map<string, ProbePoint[]>();
  for (const p of points) {
    const k = `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const out = [...groups.values()].map((g) => {
    const z = g.map((p) => p.z).sort((a, b) => a - b);
    const m = z.length % 2 ? z[z.length >> 1] : (z[z.length / 2 - 1] + z[z.length / 2]) / 2;
    return { x: g[0].x, y: g[0].y, z: m };
  });
  return { points: out, repeats: points.length - out.length };
}

/**
 * Klipper console text -> gate and points. PROBE_ACCURACY prints a "probe at" line per sample: those
 * are the gate's, not points. Only PROBE readings after the LAST gate count (an earlier, failed gate
 * and the readings around it belong to an attempt that was repeated). Chronological text expected; a
 * newest-first log (a result line before its "PROBE_ACCURACY at" header) is read in reverse.
 */
export function parseProbeLog(text: string): ParsedProbeLog {
  let lines = text.split(/\r?\n/);
  const firstHead = lines.findIndex((l) => RE_HEAD.test(l));
  const firstRes = lines.findIndex((l) => RE_RES.test(l));
  const reversed = firstHead >= 0 && firstRes >= 0 && firstRes < firstHead;
  if (reversed) lines = [...lines].reverse();
  const gates: ProbeGate[] = [];
  const problems: string[] = [];
  let inGate = false;
  let headSamples: number | undefined;
  let samples: ProbePoint[] = [];
  let after: ProbePoint[] = [];
  let discarded = 0;
  for (const line of lines) {
    const h = RE_HEAD.exec(line);
    if (h) {
      if (inGate) problems.push("a PROBE_ACCURACY run did not finish");
      inGate = true;
      headSamples = h[1] ? Number(h[1]) : undefined;
      samples = [];
      continue;
    }
    const r = RE_RES.exec(line);
    if (r) {
      if (!inGate) {
        // No header in the text: the gate's samples are the run of readings at one X,Y right before it.
        let k = after.length;
        while (k > 0 && Math.abs(after[k - 1].x - (after[after.length - 1]?.x ?? 0)) < 0.01 && Math.abs(after[k - 1].y - after[after.length - 1].y) < 0.01) k--;
        samples = after.slice(k);
        after = after.slice(0, k);
      }
      gates.push({ range: Number(r[3]), stdev: Number(r[6]), average: Number(r[4]), samples: headSamples ?? (samples.length || undefined) });
      discarded += after.length;
      after = [];
      inGate = false;
      headSamples = undefined;
      continue;
    }
    const m = RE_AT.exec(line);
    if (m) {
      const p = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
      if (inGate) samples.push(p);
      else after.push(p);
    }
  }
  if (inGate) problems.push("the last PROBE_ACCURACY run has no result line (cut off?)");
  const merged = mergeRepeats(after);
  return { points: merged.points, gate: gates.length ? gates[gates.length - 1] : null, gates, discarded, reversed, problems };
}

/* ------------------------------------------------------------ geometry */

/** Mesh value at (x, y): bilinear on the probed grid (row 0 = front = minY). */
export function meshAt(mesh: BedMesh, x: number, y: number): number {
  const { minX, maxX, minY, maxY, xCount, yCount, points } = mesh;
  const tol = 1;
  if (x < minX - tol || x > maxX + tol || y < minY - tol || y > maxY + tol) throw new Error(`Point (${x}, ${y}) is outside the mesh (${minX}..${maxX} × ${minY}..${maxY})`);
  const u = Math.min(xCount - 1, Math.max(0, ((x - minX) / (maxX - minX)) * (xCount - 1)));
  const v = Math.min(yCount - 1, Math.max(0, ((y - minY) / (maxY - minY)) * (yCount - 1)));
  const c0 = Math.min(xCount - 2, Math.floor(u));
  const r0 = Math.min(yCount - 2, Math.floor(v));
  const fu = u - c0;
  const fv = v - r0;
  const p = (r: number, c: number) => points[r][c];
  return p(r0, c0) * (1 - fu) * (1 - fv) + p(r0, c0 + 1) * fu * (1 - fv) + p(r0 + 1, c0) * (1 - fu) * fv + p(r0 + 1, c0 + 1) * fu * fv;
}

/* ------------------------------------------------------------ fitting */

export type ShapeModel = "constant" | "plane" | "quadratic";
const TERMS: Record<ShapeModel, number> = { constant: 1, plane: 3, quadratic: 6 };

/** Least squares on normalised coordinates (u, v in about −1..1). */
function design(m: ShapeModel, u: number, v: number): number[] {
  const t = [1];
  if (m !== "constant") t.push(u, v);
  if (m === "quadratic") t.push(u * u, u * v, v * v);
  return t;
}

function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-10) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

interface Fit {
  model: ShapeModel;
  coef: number[];
  sse: number;
  at: (x: number, y: number) => number;
}

function fitModel(model: ShapeModel, pts: { x: number; y: number; r: number }[], norm: { cx: number; cy: number; hx: number; hy: number }): Fit | null {
  const k = TERMS[model];
  if (pts.length < k) return null;
  const AtA = Array.from({ length: k }, () => new Array(k).fill(0));
  const Atb = new Array(k).fill(0);
  const uv = (x: number, y: number) => [(x - norm.cx) / norm.hx, (y - norm.cy) / norm.hy] as const;
  for (const p of pts) {
    const t = design(model, ...uv(p.x, p.y));
    for (let i = 0; i < k; i++) {
      Atb[i] += t[i] * p.r;
      for (let j = 0; j < k; j++) AtA[i][j] += t[i] * t[j];
    }
  }
  const coef = solve(AtA, Atb);
  if (!coef) return null;
  const at = (x: number, y: number) => design(model, ...uv(x, y)).reduce((a, t, i) => a + t * coef[i], 0);
  const sse = pts.reduce((a, p) => a + (p.r - at(p.x, p.y)) ** 2, 0);
  return { model, coef, sse, at };
}

/** Upper 1% point of F(d1, d2) for d1 = 2, 3 or 5 (table, conservative between entries). */
function fCrit(d1: number, d2: number): number {
  const t2: [number, number][] = [[2, 99], [3, 30.8], [4, 18], [5, 13.3], [6, 10.9], [8, 8.65], [10, 7.56], [15, 6.36], [20, 5.85], [30, 5.39], [60, 4.98]];
  const t3: [number, number][] = [[2, 99.2], [3, 29.5], [4, 16.7], [5, 12.1], [6, 9.78], [8, 7.59], [10, 6.55], [15, 5.42], [20, 4.94], [30, 4.51], [60, 4.13]];
  const t5: [number, number][] = [[2, 99.3], [3, 28.2], [4, 15.5], [5, 11], [6, 8.75], [8, 6.63], [10, 5.64], [15, 4.56], [20, 4.1], [30, 3.7], [60, 3.34]];
  const t = d1 === 2 ? t2 : d1 === 3 ? t3 : t5;
  let v = t[0][1];
  for (const [d, f] of t) if (d2 >= d) v = f;
  return d2 < 2 ? Infinity : v;
}

/* ------------------------------------------------------------- merge */

export interface MergeInput {
  mesh: BedMesh;
  points: ProbePoint[];
  gate: ProbeGate | null;
  /** probe − mesh of a trusted mesh (trigger overtravel), mm. */
  offset: number;
  maxRange?: number;
  maxStdev?: number;
  /** Most complex shape allowed (default quadratic; the F-test may keep a simpler one). */
  maxModel?: ShapeModel;
  maxShape?: number;
}

export interface MergePointResult extends ProbePoint {
  /** Mesh value at the point (bilinear). */
  mesh: number;
  /** probe − offset − mesh: how much higher the bed reads than the mesh assumes. */
  r: number;
  /** r − the fitted surface. */
  residual: number;
  dropped?: true;
}

export interface MergeResult {
  status: "ok" | "refused";
  reason?: string;
  /** Global correction (+ raises the nozzle), mm: the mean of r. */
  globalCorrection: number;
  /** The same as a [stepper_z] position_endstop change. */
  positionEndstopDelta: number;
  model: ShapeModel;
  /** Shape delta per mesh point (rows = front..back), the global part removed, clamped. */
  shapeDeltas: number[][];
  clamped: number;
  /** Input mesh + shapeDeltas (use with the position_endstop change). */
  mesh: string | null;
  /** Input mesh + shapeDeltas + globalCorrection (when position_endstop stays). */
  meshWithGlobal: string | null;
  points: MergePointResult[];
  stats: { n: number; used: number; spreadRms: number; fitRms: number; maxResidual: number; gateRange: number | null; gateStdev: number | null };
  warnings: string[];
}

export function mergeProbe(input: MergeInput): MergeResult {
  const { mesh, gate, offset } = input;
  const maxRange = input.maxRange ?? PROBE_GATE_MAX_RANGE;
  const maxStdev = input.maxStdev ?? PROBE_GATE_MAX_STDEV;
  const maxShape = Math.min(PROBE_MAX_SHAPE, input.maxShape ?? PROBE_MAX_SHAPE);
  const empty = (reason: string): MergeResult => ({
    status: "refused",
    reason,
    globalCorrection: 0,
    positionEndstopDelta: 0,
    model: "constant",
    shapeDeltas: mesh.points.map((r) => r.map(() => 0)),
    clamped: 0,
    mesh: null,
    meshWithGlobal: null,
    points: [],
    stats: { n: input.points.length, used: 0, spreadRms: 0, fitRms: 0, maxResidual: 0, gateRange: gate?.range ?? null, gateStdev: gate?.stdev ?? null },
    warnings: [],
  });
  if (!Number.isFinite(offset) || Math.abs(offset) > 2) return empty("the probe offset must be a number within ±2 mm");
  if (!gate) return empty(`no probe gate: run PROBE_ACCURACY SAMPLES=${PROBE_GATE_SAMPLES} at the bed centre first and pass its range and standard deviation`);
  if (!Number.isFinite(gate.range) || !Number.isFinite(gate.stdev) || gate.range < 0 || gate.stdev < 0) return empty("the gate range / standard deviation must be non-negative numbers");
  if (gate.range > maxRange || gate.stdev > maxStdev)
    return empty(
      `probe gate failed (range ${gate.range}, standard deviation ${gate.stdev}; limits ${maxRange} / ${maxStdev}): the probe does not repeat. Clean the nozzle (no plastic on it), let it cool, and run PROBE_ACCURACY again; or calibrate with the coarse test print instead`,
    );
  if (gate.samples !== undefined && gate.samples < PROBE_GATE_SAMPLES) return empty(`the gate had only ${gate.samples} samples; run PROBE_ACCURACY SAMPLES=${PROBE_GATE_SAMPLES}`);
  for (const p of input.points) if (![p.x, p.y, p.z].every(Number.isFinite)) return empty("every probe point needs numeric x, y, z");
  const { points: unique, repeats } = mergeRepeats(input.points);
  if (unique.length < 4) return empty(`only ${unique.length} distinct probe point(s); at least 4 are needed`);
  let pts: MergePointResult[];
  try {
    pts = unique.map((p) => {
      const m = meshAt(mesh, p.x, p.y);
      return { ...p, mesh: r4(m), r: p.z - offset - m, residual: 0 };
    });
  } catch (e) {
    return empty(e instanceof Error ? e.message : String(e));
  }
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const box = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  const norm = { cx: (box.x0 + box.x1) / 2, cy: (box.y0 + box.y1) / 2, hx: Math.max(1, (box.x1 - box.x0) / 2), hy: Math.max(1, (box.y1 - box.y0) / 2) };
  const distinct = (v: number[]) => new Set(v.map((a) => Math.round(a))).size;
  // A quadrant of the probed box without points (a keep-out): a quadratic would be unsupported there.
  const emptyQuadrant = [0, 1, 2, 3].some((q) => !pts.some((p) => (p.x >= norm.cx) === (q % 2 === 1) && (p.y >= norm.cy) === q >= 2));
  const maxModel: ShapeModel = emptyQuadrant && (input.maxModel ?? "quadratic") === "quadratic" ? "plane" : (input.maxModel ?? "quadratic");
  const order: ShapeModel[] = ["constant", "plane", "quadratic"].slice(0, ["constant", "plane", "quadratic"].indexOf(maxModel) + 1) as ShapeModel[];
  const choose = (use: MergePointResult[]) => {
    const data = use.map((p) => ({ x: p.x, y: p.y, r: p.r }));
    let best = fitModel("constant", data, norm)!;
    for (const m of order.slice(1)) {
      if (m === "plane" && (distinct(use.map((p) => p.x)) < 2 || distinct(use.map((p) => p.y)) < 2)) continue;
      if (m === "quadratic" && (distinct(use.map((p) => p.x)) < 3 || distinct(use.map((p) => p.y)) < 3)) continue;
      const f = fitModel(m, data, norm);
      if (!f) continue;
      const d1 = TERMS[m] - TERMS[best.model];
      const d2 = use.length - TERMS[m];
      if (d2 < 2) continue;
      // Against the best accepted so far (a symmetric bowl has no tilt: the plane step fails, the quadratic must still be tried).
      const F = f.sse <= 1e-12 ? Infinity : (best.sse - f.sse) / d1 / (f.sse / d2);
      if (F > fCrit(d1, d2)) best = f;
    }
    return best;
  };
  // One bad reading (a blob, a scratch) must not bend the surface: drop the worst point while it is far
  // off the others' fit (> max(0.05, 4 σ)), at most a tenth of the points.
  let used = pts;
  let fit = choose(used);
  const maxDrop = Math.floor(pts.length / 10);
  for (let k = 0; k < maxDrop; k++) {
    const res = used.map((p) => p.r - fit.at(p.x, p.y));
    const sigma = Math.sqrt(fit.sse / Math.max(1, used.length - TERMS[fit.model]));
    const worst = res.reduce((a, v, i) => (Math.abs(v) > Math.abs(res[a]) ? i : a), 0);
    if (Math.abs(res[worst]) <= Math.max(0.05, 4 * sigma)) break;
    const rest = used.filter((_, i) => i !== worst);
    const f2 = choose(rest);
    const sigma2 = Math.sqrt(f2.sse / Math.max(1, rest.length - TERMS[f2.model]));
    if (Math.abs(used[worst].r - f2.at(used[worst].x, used[worst].y)) <= Math.max(0.05, 4 * sigma2)) break;
    used[worst].dropped = true;
    used = rest;
    fit = f2;
  }
  const g = used.reduce((a, p) => a + p.r, 0) / used.length;
  // Beyond this the offset is stale or wrong (a sign slip gives 2 × 0.3), or the head moved a lot: no
  // recommendation; the coarse test print measures it without trusting the offset.
  if (Math.abs(g) > PROBE_MAX_GLOBAL)
    return {
      ...empty(
        `the global correction would be ${g > 0 ? "+" : ""}${r3(g)} mm, beyond ±${PROBE_MAX_GLOBAL}: the probe offset (${offset}) is probably wrong or stale (check its sign and calibrate_probe_offset), or the global Z is far off: measure it with the coarse test print (generate_coarse_test) instead`,
      ),
      points: pts.map((p) => ({ ...p, r: r4(p.r) })),
    };
  for (const p of pts) p.residual = r4(p.r - fit.at(p.x, p.y));
  for (const p of pts) p.r = r4(p.r);
  // Shape at the mesh points, coordinates clamped to the probed box (no extrapolation), global removed.
  let clamped = 0;
  const shapeDeltas = mesh.points.map((row, r) =>
    row.map((_, c) => {
      const x = mesh.minX + (c * (mesh.maxX - mesh.minX)) / Math.max(1, mesh.xCount - 1);
      const y = mesh.minY + (r * (mesh.maxY - mesh.minY)) / Math.max(1, mesh.yCount - 1);
      const s = fit.at(Math.min(box.x1, Math.max(box.x0, x)), Math.min(box.y1, Math.max(box.y0, y))) - g;
      if (Math.abs(s) > maxShape) clamped++;
      return r3(Math.max(-maxShape, Math.min(maxShape, s)));
    }),
  );
  const shifted = (add: number) => serializeMesh({ ...mesh, points: mesh.points.map((row, r) => row.map((v, c) => Number((v + shapeDeltas[r][c] + add).toFixed(6)))) });
  const spreadRms = Math.sqrt(used.reduce((a, p) => a + (p.r - g) ** 2, 0) / used.length);
  const fitRms = Math.sqrt(fit.sse / used.length);
  const maxResidual = Math.max(...used.map((p) => Math.abs(p.residual)));
  const warnings: string[] = [];
  const dropped = pts.filter((p) => p.dropped);
  if (dropped.length) warnings.push(`${dropped.map((p) => `(${p.x}, ${p.y})`).join(", ")} left out: far off the other points' smooth surface (a blob, a bad reading, or a local warp the ladder must fix)`);
  if (repeats) warnings.push(`${repeats} repeated reading(s) at the same X,Y merged by their median`);
  if (emptyQuadrant && maxModel === "plane" && (input.maxModel ?? "quadratic") === "quadratic") warnings.push("a quadrant of the probed area has no points (keep-outs): the shape is limited to a plane");
  if (clamped) warnings.push(`${clamped} mesh point(s) clamped to ±${maxShape} mm: run the probe again after applying, or let the ladder do the rest`);
  if (fitRms > 0.05) warnings.push(`the probe points scatter ${r3(fitRms)} mm around a smooth surface: local bumps the ladder must fix, or unreliable readings`);
  return {
    status: "ok",
    globalCorrection: r3(g),
    positionEndstopDelta: r3(-g),
    model: fit.model,
    shapeDeltas,
    clamped,
    mesh: shifted(0),
    meshWithGlobal: shifted(r3(g)),
    points: pts,
    stats: { n: pts.length, used: used.length, spreadRms: r4(spreadRms), fitRms: r4(fitRms), maxResidual: r4(maxResidual), gateRange: gate.range, gateStdev: gate.stdev },
    warnings,
  };
}

/* ------------------------------------------------------- calibration */

export interface CalibrationPoint extends ProbePoint {
  /** The trusted mesh's value at the point; computed from `mesh` when omitted. */
  mesh?: number;
}

export interface OffsetCalibration {
  offset: number;
  sd: number;
  n: number;
  min: number;
  max: number;
  points: { x: number; y: number; z: number; mesh: number; diff: number }[];
  warnings: string[];
}

/** probe − trusted mesh at each point; the offset is their mean. */
export function calibrateOffset(points: CalibrationPoint[], mesh?: BedMesh): OffsetCalibration {
  if (points.length < 3) throw new Error("At least 3 probe points are needed to calibrate the offset");
  const rows = points.map((p) => {
    if (![p.x, p.y, p.z].every(Number.isFinite)) throw new Error("every point needs numeric x, y, z");
    let m = p.mesh;
    if (m === undefined) {
      if (!mesh) throw new Error("Pass the trusted mesh, or the mesh value at every point");
      m = meshAt(mesh, p.x, p.y);
    }
    return { x: p.x, y: p.y, z: p.z, mesh: r4(m), diff: r4(p.z - m) };
  });
  const d = rows.map((r) => r.diff);
  const mean = d.reduce((a, v) => a + v, 0) / d.length;
  const sd = Math.sqrt(d.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, d.length - 1));
  const warnings: string[] = [];
  if (sd > 0.05) warnings.push(`the points disagree with the mesh by ${r3(sd)} mm (standard deviation): the mesh is not trusted enough, or the probe readings were not clean`);
  return { offset: r4(mean), sd: r4(sd), n: d.length, min: Math.min(...d), max: Math.max(...d), points: rows, warnings };
}

/* ------------------------------------------------------------ history */

export interface ProbeOffsetRecord {
  timestamp: string;
  offset: number;
  sd: number | null;
  n: number;
  source: "points" | "manual";
  note?: string;
}

/** Drift of a new offset against the printer's history (median of the earlier records). */
export function offsetDrift(history: ProbeOffsetRecord[], offset: number): { reference: number | null; drift: number | null; warning: string | null } {
  if (!history.length) return { reference: null, drift: null, warning: null };
  const s = history.map((h) => h.offset).sort((a, b) => a - b);
  const ref = s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const drift = r4(offset - ref);
  return {
    reference: r4(ref),
    drift,
    warning:
      Math.abs(drift) > PROBE_DRIFT_WARN
        ? `the probe offset moved by ${drift > 0 ? "+" : ""}${r3(drift)} mm from its history (${r3(ref)}, ${history.length} record(s)): the probe trigger is not stable between sessions (nozzle state, temperature, mounting); do not trust probe merges until it repeats`
        : null,
  };
}

/** The offset to use: the latest record. */
export function currentOffset(history: ProbeOffsetRecord[]): ProbeOffsetRecord | null {
  return history.length ? history[history.length - 1] : null;
}
