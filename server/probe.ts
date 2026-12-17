/**
 * Probe pre-step I/O: merge and offset calibration with the per-printer
 * history in <home>/sessions/<printer>/session.json (`Session.probe`).
 * Nothing here talks to a printer: the agent sends the commands from
 * `planProbe` and passes back the console replies.
 */
import { parseMeshText } from "@/core/correct";
import type { ProbeRunRecord, Session } from "@/core/history";
import {
  calibrateOffset,
  currentOffset,
  mergeProbe,
  offsetDrift,
  parseProbeLog,
  PROBE_DRIFT_WARN,
  PROBE_GATE_MAX_RANGE,
  PROBE_GATE_MAX_STDEV,
  PROBE_GATE_SAMPLES,
  VYPER_SEED_OFFSET,
  type CalibrationPoint,
  type MergeResult,
  type OffsetCalibration,
  type ProbeGate,
  type ProbeOffsetRecord,
  type ProbePoint,
  type ShapeModel,
} from "@/core/probe";
import { loadSession, sanitizeSessionName, saveSession } from "./historyStore";

async function openSession(name: string): Promise<Session> {
  const n = sanitizeSessionName(name);
  const s = (await loadSession(n)) ?? { name: n, created: new Date().toISOString(), iterations: [] };
  s.probe ??= { offsets: [], runs: [] };
  s.probe.runs ??= [];
  return s;
}

/**
 * Points and gate from explicit values and/or Klipper console text. A log whose gate run is unfinished
 * is refused; an explicit gate must agree with the log's (it cannot override a failed one).
 */
export function probeInputs(a: { points?: ProbePoint[]; gate?: ProbeGate | null; probeLog?: string }) {
  const log = a.probeLog ? parseProbeLog(a.probeLog) : null;
  if (log?.problems.length) throw new Error(`probe_log: ${log.problems.join("; ")}`);
  if (a.gate && log?.gate && (Math.abs(a.gate.range - log.gate.range) > 1e-6 || Math.abs(a.gate.stdev - log.gate.stdev) > 1e-6))
    throw new Error(`the gate passed (range ${a.gate.range}, stdev ${a.gate.stdev}) differs from the last one in probe_log (range ${log.gate.range}, stdev ${log.gate.stdev}); pass one of them`);
  const points = a.points && a.points.length ? a.points : (log?.points ?? []);
  const gate = a.gate ?? log?.gate ?? null;
  const notes: string[] = [];
  if (log?.discarded) notes.push(`${log.discarded} PROBE reading(s) before the last PROBE_ACCURACY were ignored (an earlier attempt)`);
  if (log?.reversed) notes.push("probe_log was newest-first and was read in reverse");
  return { points, gate, notes };
}

export interface ProbeMergeRequest {
  meshText: string;
  /** Mesh profile to read from mesh_text (default: the first [bed_mesh] block). */
  profile?: string;
  points?: ProbePoint[];
  gate?: ProbeGate | null;
  probeLog?: string;
  /** probe − mesh; omitted: the session's latest calibration. */
  offset?: number;
  session?: string;
  maxRange?: number;
  maxStdev?: number;
  maxModel?: ShapeModel;
}

export interface ProbeMergeResponse extends MergeResult {
  offset: number | null;
  offsetSource: "explicit" | "session" | null;
  offsetRecord: ProbeOffsetRecord | null;
  session?: { name: string; file: string; run: number };
}

export async function runProbeMerge(req: ProbeMergeRequest): Promise<ProbeMergeResponse> {
  const mesh = parseMeshText(req.meshText, req.profile);
  const { points, gate, notes } = probeInputs(req);
  const session = req.session ? await openSession(req.session) : null;
  let offset: number | null = null;
  let offsetSource: ProbeMergeResponse["offsetSource"] = null;
  let offsetRecord: ProbeOffsetRecord | null = null;
  const extraWarnings: string[] = [];
  if (req.offset !== undefined) {
    offset = req.offset;
    offsetSource = "explicit";
    // An explicit offset must not silently bypass this printer's calibration.
    const latest = session ? currentOffset(session.probe!.offsets) : null;
    if (latest && Math.abs(latest.offset - req.offset) > PROBE_DRIFT_WARN)
      throw new Error(
        `offset ${req.offset} differs from session "${session!.name}"'s latest calibration (${latest.offset}, ${latest.timestamp}) by more than ${PROBE_DRIFT_WARN} mm: leave offset out to use the calibration, or recalibrate (calibrate_probe_offset)`,
      );
  } else if (session) {
    offsetRecord = currentOffset(session.probe!.offsets);
    if (offsetRecord) {
      offset = offsetRecord.offset;
      offsetSource = "session";
      const offs = session.probe!.offsets.map((o) => o.offset);
      const spread = Math.max(...offs) - Math.min(...offs);
      if (offs.length >= 2 && spread > PROBE_DRIFT_WARN)
        extraWarnings.push(`the probe offset history spans ${spread.toFixed(3)} mm (${offs.length} calibrations): the probe↔mesh relation is not stable yet; confirm the global correction with the ladder`);
    }
  }
  if (offset === null) {
    const base = mergeProbe({ mesh, points, gate, offset: 0 });
    return {
      ...base,
      status: "refused",
      reason: `no probe offset for this printer: calibrate it first with calibrate_probe_offset (probe points on a trusted mesh, right after a ladder pass), or pass offset (probe − mesh) measured on THIS printer (the Anycubic Vyper measured ${VYPER_SEED_OFFSET} on 2026-12-17; other printers differ)${req.session ? ` (session "${req.session}" has none)` : " (and pass session)"}`,
      globalCorrection: 0,
      positionEndstopDelta: 0,
      mesh: null,
      meshWithGlobal: null,
      offset: null,
      offsetSource: null,
      offsetRecord: null,
    };
  }
  const res = mergeProbe({ mesh, points, gate, offset, maxRange: req.maxRange, maxStdev: req.maxStdev, maxModel: req.maxModel });
  if (res.status === "ok") res.warnings.push(...extraWarnings, ...notes);
  const out: ProbeMergeResponse = { ...res, offset, offsetSource, offsetRecord };
  if (session) {
    const run: ProbeRunRecord = {
      timestamp: new Date().toISOString(),
      offset,
      offsetSource: offsetSource!,
      gate: gate ? { range: gate.range, stdev: gate.stdev } : null,
      points: points.map((p) => ({ x: p.x, y: p.y, z: p.z })),
      status: res.status,
      reason: res.reason,
      globalCorrection: res.globalCorrection,
      model: res.model,
      fitRms: res.stats.fitRms,
    };
    session.probe!.runs!.push(run);
    const file = await saveSession(session);
    out.session = { name: session.name, file, run: session.probe!.runs!.length };
  }
  return out;
}

export interface ProbeCalibrationRequest {
  session: string;
  /** The TRUSTED mesh (just after a ladder pass); optional when every point carries its mesh value. */
  meshText?: string;
  points?: CalibrationPoint[];
  probeLog?: string;
  /** PROBE_ACCURACY stats of the same session (required with points; may come from probe_log). */
  gate?: ProbeGate | null;
  profile?: string;
  maxRange?: number;
  maxStdev?: number;
  /** Record this offset directly (e.g. a known value) instead of computing it from points. */
  offset?: number;
  note?: string;
}

export interface ProbeCalibrationResponse {
  record: ProbeOffsetRecord;
  calibration: OffsetCalibration | null;
  drift: { reference: number | null; drift: number | null; warning: string | null };
  history: ProbeOffsetRecord[];
  session: { name: string; file: string };
}

export async function runProbeCalibration(req: ProbeCalibrationRequest): Promise<ProbeCalibrationResponse> {
  const session = await openSession(req.session);
  const before = [...session.probe!.offsets];
  let record: ProbeOffsetRecord;
  let calibration: OffsetCalibration | null = null;
  if (req.offset !== undefined && !(req.points?.length || req.probeLog)) {
    if (!Number.isFinite(req.offset) || Math.abs(req.offset) > 2) throw new Error("offset must be a number within ±2 mm");
    record = { timestamp: new Date().toISOString(), offset: req.offset, sd: null, n: 0, source: "manual", note: req.note };
  } else {
    if (req.offset !== undefined) throw new Error("Pass either offset (a known value) or probe points, not both");
    const { points, gate } = probeInputs({ points: req.points, gate: req.gate, probeLog: req.probeLog });
    if (!gate) throw new Error(`no probe gate: run PROBE_ACCURACY SAMPLES=${PROBE_GATE_SAMPLES} first and pass its range and standard deviation (a dirty nozzle must not become the printer's offset)`);
    const maxRange = req.maxRange ?? PROBE_GATE_MAX_RANGE;
    const maxStdev = req.maxStdev ?? PROBE_GATE_MAX_STDEV;
    if (gate.range > maxRange || gate.stdev > maxStdev || (gate.samples !== undefined && gate.samples < PROBE_GATE_SAMPLES))
      throw new Error(`probe gate failed (range ${gate.range}, stdev ${gate.stdev}${gate.samples !== undefined ? `, ${gate.samples} samples` : ""}; limits ${maxRange} / ${maxStdev}, ${PROBE_GATE_SAMPLES} samples): clean the nozzle and repeat; nothing was recorded`);
    const mesh = req.meshText ? parseMeshText(req.meshText, req.profile) : undefined;
    calibration = calibrateOffset(points as CalibrationPoint[], mesh);
    record = { timestamp: new Date().toISOString(), offset: calibration.offset, sd: calibration.sd, n: calibration.n, source: "points", note: req.note };
  }
  const drift = offsetDrift(before, record.offset);
  session.probe!.offsets.push(record);
  const file = await saveSession(session);
  return { record, calibration, drift, history: session.probe!.offsets, session: { name: session.name, file } };
}
