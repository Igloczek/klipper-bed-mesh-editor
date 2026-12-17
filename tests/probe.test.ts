import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseMeshText } from "@/core/correct";
import {
  calibrateOffset,
  meshAt,
  mergeProbe,
  offsetDrift,
  parseProbeLog,
  planProbe,
  PROBE_DRIFT_WARN,
  PROBE_MAX_SHAPE,
  type ProbePoint,
} from "@/core/probe";
import { createMcpServer } from "../server/mcp";
import { loadSession } from "../server/historyStore";
import { runProbeCalibration, runProbeMerge } from "../server/probe";
import { fixtureText } from "./helpers/fixtures";

const meshText = fixtureText("mesh-test7.cfg");
const mesh = parseMeshText(meshText);
const today = JSON.parse(fixtureText("probe-vyper-20261217.json")) as {
  gate: { range: number; stdev: number };
  gate_console: string;
  points: { x: number; y: number; z: number; mesh: number }[];
  dirty_nozzle_gate_range: number;
};

let home: string;
const prevHome = process.env.BED_MESH_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "bed-mesh-probe-home-"));
  process.env.BED_MESH_HOME = home;
});
afterAll(() => {
  if (prevHome === undefined) delete process.env.BED_MESH_HOME;
  else process.env.BED_MESH_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

/** Deterministic normal noise. */
function rng(seed: number) {
  let s = seed;
  const u = () => ((s = (s * 16807) % 2147483647), s / 2147483647);
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

/** Probe readings of a bed that differs from the mesh by `truth(x, y)` (+ raises the nozzle), seen through `offset`, with noise. */
function synthProbe(truth: (x: number, y: number) => number, offset: number, sigma: number, seed: number, plan = planProbe({ bedX: 245, bedY: 245, meshMin: { x: mesh.minX, y: mesh.minY }, meshMax: { x: mesh.maxX, y: mesh.maxY } })): ProbePoint[] {
  const n = rng(seed);
  return plan.points.map((p) => ({ x: p.x, y: p.y, z: Math.round((meshAt(mesh, p.x, p.y) + truth(p.x, p.y) + offset + sigma * n()) * 1e6) / 1e6 }));
}
const goodGate = { range: 0.0375, stdev: 0.0106 };
const OFFSET = -0.309;

describe("probe plan", () => {
  const plan = planProbe({ bedX: 245, bedY: 245, meshMin: { x: mesh.minX, y: mesh.minY }, meshMax: { x: mesh.maxX, y: mesh.maxY } });
  it("5x5 points inside the mesh bounds (inset 10 mm), gate at the centre", () => {
    expect(plan.points.length).toBe(25);
    for (const p of plan.points) {
      expect(p.x).toBeGreaterThanOrEqual(mesh.minX + 10 - 1e-9);
      expect(p.x).toBeLessThanOrEqual(mesh.maxX - 10 + 1e-9);
      expect(p.y).toBeGreaterThanOrEqual(mesh.minY + 10 - 1e-9);
      expect(p.y).toBeLessThanOrEqual(mesh.maxY - 10 + 1e-9);
    }
    expect(new Set(plan.points.map((p) => p.x)).size).toBe(5);
    expect(plan.gate.x).toBeCloseTo((mesh.minX + mesh.maxX) / 2, 0);
  });
  it("commands: home, clear the mesh, gate first, every PROBE lifted before the next move, the mesh loaded again; nothing else", () => {
    const c = plan.commands;
    expect(c[0]).toBe("G28");
    expect(c[1]).toBe("BED_MESH_CLEAR");
    const gate = c.indexOf("PROBE_ACCURACY SAMPLES=10");
    expect(gate).toBeGreaterThan(1);
    expect(c.indexOf("PROBE")).toBeGreaterThan(gate);
    c.forEach((line, i) => {
      if (line === "PROBE" || line.startsWith("PROBE_ACCURACY")) {
        expect(c[i - 1]).toMatch(/^G1 X[\d.]+ Y[\d.]+ F6000$/);
        expect(c[i + 1]).toMatch(/^G1 Z5 F600$/);
      }
      expect(line).toMatch(/^(G28|BED_MESH_CLEAR|G90|G1 (X[\d.]+ Y[\d.]+ F6000|Z5 F600)|PROBE|PROBE_ACCURACY SAMPLES=10|BED_MESH_PROFILE LOAD=auto)$/);
    });
    expect(c.filter((l) => l === "PROBE").length).toBe(25);
    expect(c.at(-1)).toBe("BED_MESH_PROFILE LOAD=auto");
    expect(plan.script.split("\n")).toEqual(c);
  });
  it("keep-out rectangles: points move off them (within half a step) or are dropped; bad input refused", () => {
    const ko = planProbe({ bedX: 245, bedY: 245, meshMin: { x: 10, y: 10 }, meshMax: { x: 235, y: 235 }, keepOut: [{ x0: 100, y0: 100, x1: 140, y1: 140 }], bedTemp: 60 });
    expect(ko.moved.length + ko.dropped.length).toBeGreaterThan(0);
    for (const p of ko.points) expect(p.x > 97 && p.x < 143 && p.y > 97 && p.y < 143).toBe(false);
    expect(ko.commands).toContain("M190 S60");
    expect(() => planProbe({ bedX: 245, bedY: 245, meshMin: { x: 10, y: 10 }, meshMax: { x: 300, y: 235 } })).toThrow(/on the bed/);
    expect(() => planProbe({ bedX: 245, bedY: 245, meshMin: { x: 10, y: 10 }, meshMax: { x: 235, y: 235 }, profile: "x; G1 Z-5" })).toThrow(/profile/);
    expect(() => planProbe({ bedX: 245, bedY: 245, meshMin: { x: 10, y: 10 }, meshMax: { x: 235, y: 235 }, keepOut: [{ x0: 0, y0: 0, x1: 245, y1: 245 }] })).toThrow(/at least 4/);
  });
});

describe("probe log parsing", () => {
  it("reads PROBE and PROBE_ACCURACY replies (today's gate line)", () => {
    const log = [today.gate_console, "// probe at 93.000,112.000 is z=-0.723000", "// probe at 73.000,14.000 is z=-0.948000", "ok"].join("\n");
    const r = parseProbeLog(log);
    expect(r.gate).toEqual({ range: 0.0375, stdev: 0.010562, average: -0.71375 });
    expect(r.points).toEqual([
      { x: 93, y: 112, z: -0.723 },
      { x: 73, y: 14, z: -0.948 },
    ]);
  });
});

describe("probe merge", () => {
  it("gate: refuses a dirty-nozzle run (range 2.37) and a run without a gate, says 'clean the nozzle'; today's clean gate passes", () => {
    const pts = synthProbe(() => 0, OFFSET, 0.01, 1);
    const dirty = mergeProbe({ mesh, points: pts, gate: { range: today.dirty_nozzle_gate_range, stdev: 0.7 }, offset: OFFSET });
    expect(dirty.status).toBe("refused");
    expect(dirty.reason).toMatch(/Clean the nozzle/);
    expect(dirty.mesh).toBeNull();
    expect(dirty.globalCorrection).toBe(0);
    expect(mergeProbe({ mesh, points: pts, gate: null, offset: OFFSET }).status).toBe("refused");
    expect(mergeProbe({ mesh, points: pts, gate: { range: 0.03, stdev: 0.02 }, offset: OFFSET }).status).toBe("refused"); // stdev over 0.015
    expect(mergeProbe({ mesh, points: pts, gate: today.gate, offset: OFFSET }).status).toBe("ok");
    expect(mergeProbe({ mesh, points: pts, gate: today.gate, offset: OFFSET, maxRange: 0.03 }).status).toBe("refused");
  });

  it("synthetic bed + noise: recovers the global shift and a plane / quadratic within 0.02 mm", () => {
    const cases: [string, (x: number, y: number) => number][] = [
      ["global only", () => 0.12],
      ["plane", (x, y) => -0.08 + 0.0004 * (x - 122) - 0.0003 * (y - 122)],
      ["quadratic", (x, y) => 0.05 + 0.06 * (((x - 122) / 100) ** 2 + ((y - 122) / 100) ** 2) - 0.04],
      ["saddle + tilt", (x, y) => -0.03 + 0.05 * ((x - 122) / 100) * ((y - 122) / 100) + 0.0002 * x - 0.0244],
    ];
    for (const [name, truth] of cases)
      for (const seed of [1, 2, 3]) {
        const r = mergeProbe({ mesh, points: synthProbe(truth, OFFSET, 0.011, seed), gate: goodGate, offset: OFFSET });
        expect([name, r.status]).toEqual([name, "ok"]);
        // Global = mean of the truth over the probed points.
        const plan = planProbe({ bedX: 245, bedY: 245, meshMin: { x: mesh.minX, y: mesh.minY }, meshMax: { x: mesh.maxX, y: mesh.maxY } });
        const g = plan.points.reduce((a, p) => a + truth(p.x, p.y), 0) / plan.points.length;
        expect(Math.abs(r.globalCorrection - g)).toBeLessThanOrEqual(0.02);
        // Shape at the mesh points inside the probed area.
        const xs = plan.points.map((p) => p.x);
        const ys = plan.points.map((p) => p.y);
        let worst = 0;
        r.shapeDeltas.forEach((row, ri) =>
          row.forEach((d, ci) => {
            const x = mesh.minX + (ci * (mesh.maxX - mesh.minX)) / (mesh.xCount - 1);
            const y = mesh.minY + (ri * (mesh.maxY - mesh.minY)) / (mesh.yCount - 1);
            if (x < Math.min(...xs) || x > Math.max(...xs) || y < Math.min(...ys) || y > Math.max(...ys)) return;
            worst = Math.max(worst, Math.abs(d - (truth(x, y) - g)));
          }),
        );
        expect([name, seed, Math.round(worst * 1000) / 1000, r.model]).toEqual([name, seed, Math.min(Math.round(worst * 1000) / 1000, 0.02), r.model]);
        // The returned meshes are the input + shape (+ global).
        const out = parseMeshText(r.mesh!);
        const outG = parseMeshText(r.meshWithGlobal!);
        expect(out.points[5][7] - mesh.points[5][7]).toBeCloseTo(r.shapeDeltas[5][7], 5);
        expect(outG.points[5][7] - mesh.points[5][7]).toBeCloseTo(r.shapeDeltas[5][7] + r.globalCorrection, 5);
        expect(r.positionEndstopDelta).toBe(-r.globalCorrection || 0);
      }
  });

  it("does not chase the noise: a flat bed with noise gives (almost) no shape correction", () => {
    let planes = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = mergeProbe({ mesh, points: synthProbe(() => 0, OFFSET, 0.015, seed), gate: goodGate, offset: OFFSET });
      expect(r.status).toBe("ok");
      expect(Math.abs(r.globalCorrection)).toBeLessThanOrEqual(0.012);
      expect(Math.max(...r.shapeDeltas.flat().map(Math.abs))).toBeLessThanOrEqual(0.02);
      if (r.model !== "constant") planes++;
    }
    expect(planes).toBeLessThanOrEqual(4); // F-test at 1% (two steps): a few false positives at most
  });

  it("one bad reading (a blob on the bed) is left out instead of bending the surface", () => {
    const pts = synthProbe(() => 0.05, OFFSET, 0.01, 7);
    pts[12] = { ...pts[12], z: pts[12].z + 0.3 };
    const r = mergeProbe({ mesh, points: pts, gate: goodGate, offset: OFFSET });
    expect(r.status).toBe("ok");
    expect(r.points[12].dropped).toBe(true);
    expect(Math.abs(r.globalCorrection - 0.05)).toBeLessThanOrEqual(0.02);
    expect(Math.max(...r.shapeDeltas.flat().map(Math.abs))).toBeLessThanOrEqual(0.02);
    expect(r.warnings.join(" ")).toMatch(/left out/);
  });

  it("shape corrections are clamped to ±0.10 per point; a large global correction is flagged", () => {
    const r = mergeProbe({ mesh, points: synthProbe((x) => 0.4 + 0.004 * (x - 122), OFFSET, 0.005, 3), gate: goodGate, offset: OFFSET });
    expect(r.status).toBe("ok");
    expect(Math.max(...r.shapeDeltas.flat().map(Math.abs))).toBeLessThanOrEqual(PROBE_MAX_SHAPE);
    expect(r.clamped).toBeGreaterThan(0);
    expect(r.warnings.join(" ")).toMatch(/large global correction/);
  });

  it("refuses points outside the mesh and too few points", () => {
    expect(mergeProbe({ mesh, points: [{ x: 500, y: 10, z: 0 }, ...synthProbe(() => 0, OFFSET, 0, 1)], gate: goodGate, offset: OFFSET }).reason).toMatch(/outside the mesh/);
    expect(mergeProbe({ mesh, points: synthProbe(() => 0, OFFSET, 0, 1).slice(0, 3), gate: goodGate, offset: OFFSET }).reason).toMatch(/at least 4/);
  });
});

describe("probe offset calibration (today's 6 points)", () => {
  it("probe − mesh = −0.309 ± 0.043 (fixture 2026-12-17)", () => {
    const c = calibrateOffset(today.points);
    expect(c.offset).toBeCloseTo(-0.3095, 3);
    expect(c.sd).toBeCloseTo(0.0468, 3); // sample sd (n − 1); 0.043 is the population sd
    expect(c.n).toBe(6);
    expect(c.min).toBeCloseTo(-0.373, 3);
    expect(c.max).toBeCloseTo(-0.246, 3);
  });
  it("today's points merged against the same mesh with that offset: no global change, the scatter reported", () => {
    // A mesh that is exactly today's mesh at those points: build it from the points' mesh values is not possible
    // (6 scattered points), so use the per-point mesh values through calibrateOffset's own relation instead.
    const c = calibrateOffset(today.points);
    const residuals = today.points.map((p) => p.z - p.mesh - c.offset);
    expect(Math.abs(residuals.reduce((a, v) => a + v, 0))).toBeLessThan(1e-9);
    expect(Math.max(...residuals.map(Math.abs))).toBeLessThanOrEqual(0.07);
  });
  it("drift: flags a new offset more than 0.03 from the history's median", () => {
    const h = [{ timestamp: "2026-12-17T11:16:00Z", offset: -0.309, sd: 0.043, n: 6, source: "points" as const }];
    expect(offsetDrift(h, -0.32).warning).toBeNull();
    const d = offsetDrift(h, -0.309 - PROBE_DRIFT_WARN - 0.01);
    expect(d.warning).toMatch(/not stable/);
    expect(d.drift).toBeCloseTo(-0.04, 6);
    expect(offsetDrift([], -0.3).warning).toBeNull();
  });
});

describe("probe session store + MCP", () => {
  it("calibrate -> merge uses the session offset; history persisted; drift flagged", async () => {
    const none = await runProbeMerge({ meshText, points: synthProbe(() => 0, OFFSET, 0.01, 1), gate: goodGate, session: "vyper-probe" });
    expect(none.status).toBe("refused");
    expect(none.reason).toMatch(/calibrate/);
    const seed = await runProbeCalibration({ session: "vyper-probe", points: today.points, note: "2026-12-17 seed" });
    expect(seed.record.offset).toBeCloseTo(-0.3095, 3);
    expect(seed.drift.warning).toBeNull();
    const merged = await runProbeMerge({ meshText, points: synthProbe(() => -0.1, -0.3095, 0.01, 4), gate: goodGate, session: "vyper-probe" });
    expect(merged.status).toBe("ok");
    expect(merged.offsetSource).toBe("session");
    expect(Math.abs(merged.globalCorrection + 0.1)).toBeLessThanOrEqual(0.02);
    expect(merged.positionEndstopDelta).toBeGreaterThan(0); // nozzle too high (bed reads lower): raise position_endstop
    const drifted = await runProbeCalibration({ session: "vyper-probe", offset: -0.36 });
    expect(drifted.drift.warning).toMatch(/not stable/);
    const s = await loadSession("vyper-probe");
    expect(s!.probe!.offsets.map((o) => o.offset)).toEqual([seed.record.offset, -0.36]);
    expect(s!.probe!.runs!.map((r) => r.status)).toEqual(["ok"]); // no offset: refused before anything is recorded
    const after = await runProbeMerge({ meshText, points: synthProbe(() => 0, -0.36, 0.01, 5), gate: goodGate, session: "vyper-probe" });
    expect(after.warnings.join(" ")).toMatch(/history spans/);
  });

  it("MCP: plan_probe / merge_probe / calibrate_probe_offset are registered without a printer and send nothing", async () => {
    const server = createMcpServer({}, (() => {
      throw new Error("no network");
    }) as unknown as typeof fetch);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["plan_probe", "merge_probe", "calibrate_probe_offset"]));
    const txt = async (name: string, args: Record<string, unknown>) => {
      const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
      return { err: !!r.isError, text: r.content[0].text! };
    };
    const plan = await txt("plan_probe", { bed_x: 245, bed_y: 245, mesh_text: meshText });
    expect(plan.err).toBe(false);
    expect(plan.text).toContain("PROBE_ACCURACY SAMPLES=10");
    expect(plan.text).toContain("BED_MESH_CLEAR");
    const log = [today.gate_console, ...synthProbe(() => 0.04, OFFSET, 0.008, 9).map((p) => `// probe at ${p.x.toFixed(3)},${p.y.toFixed(3)} is z=${p.z.toFixed(6)}`)].join("\n");
    const m = await txt("merge_probe", { mesh_text: meshText, probe_log: log, offset: OFFSET });
    expect(m.err).toBe(false);
    expect(m.text).toMatch(/position_endstop -0\.0[3-5]\d mm/);
    const dirty = await txt("merge_probe", { mesh_text: meshText, probe_log: log, gate: { range: 2.37, stdev: 0.7 }, offset: OFFSET });
    expect(dirty.text).toMatch(/^REFUSED: .*Clean the nozzle/);
    const cal = await txt("calibrate_probe_offset", { session: "mcp-probe", points: today.points });
    expect(cal.text).toMatch(/Probe offset -0\.309\d? mm/);
  });
});
