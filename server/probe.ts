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

/** Points and gate from explicit values and/or Klipper console text (explicit values win). */
export function probeInputs(a: { points?: ProbePoint[]; gate?: ProbeGate | null; probeLog?: string }) {
  const log = a.probeLog ? parseProbeLog(a.probeLog) : { points: [], gate: null };
  const points = a.points && a.points.length ? a.points : log.points;
  const gate = a.gate ?? log.gate;
  return { points, gate };
}

export interface ProbeMergeRequest {
  meshText: string;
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
  const mesh = parseMeshText(req.meshText);
  const { points, gate } = probeInputs(req);
  const session = req.session ? await openSession(req.session) : null;
  let offset: number | null = null;
  let offsetSource: ProbeMergeResponse["offsetSource"] = null;
  let offsetRecord: ProbeOffsetRecord | null = null;
  const extraWarnings: string[] = [];
  if (req.offset !== undefined) {
    offset = req.offset;
    offsetSource = "explicit";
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
      reason: `no probe offset: pass offset (probe − mesh, e.g. -0.309 measured on the Vyper on 2026-12-17) or calibrate it first with calibrate_probe_offset${req.session ? ` (session "${req.session}" has none)` : " (and pass session)"}`,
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
  if (res.status === "ok") res.warnings.push(...extraWarnings);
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
    const { points } = probeInputs({ points: req.points, probeLog: req.probeLog });
    const mesh = req.meshText ? parseMeshText(req.meshText) : undefined;
    calibration = calibrateOffset(points as CalibrationPoint[], mesh);
    record = { timestamp: new Date().toISOString(), offset: calibration.offset, sd: calibration.sd, n: calibration.n, source: "points", note: req.note };
  }
  const drift = offsetDrift(before, record.offset);
  session.probe!.offsets.push(record);
  const file = await saveSession(session);
  return { record, calibration, drift, history: session.probe!.offsets, session: { name: session.name, file } };
}
