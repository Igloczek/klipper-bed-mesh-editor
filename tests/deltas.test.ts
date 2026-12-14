import { describe, expect, it } from "bun:test";
import { applyDeltas, computeDeltas, roundTo } from "@/core/deltas";
import { compareWithPrevious, makeIteration, type Session } from "@/core/history";
import { DEFAULT_CORRECTION, type CellResult, type Classification, type CorrectResult } from "@/core/types";
import { parseMeshText } from "@/core/correct";
import { serializeMesh } from "@/utils/meshParser";
import { fixtureText } from "./helpers/fixtures";

function cls(scores: number[][]): Classification {
  return {
    rows: scores.length,
    cols: scores[0].length,
    mode: "backlit",
    cells: scores.map((row, r) =>
      row.map(
        (s, c): CellResult => ({
          row: r,
          col: c,
          score: s,
          cls: Math.abs(s) < 0.3 ? "ok" : s > 0 ? "too_close" : "too_high",
          confidence: 1,
          features: {},
        }),
      ),
    ),
  };
}

describe("deltas", () => {
  it("rounds to 0.005 without float noise", () => {
    expect(roundTo(0.0149999, 0.005)).toBe(0.015);
    expect(roundTo(-0.0024, 0.005)).toBe(0);
    expect(Object.is(roundTo(-0.001, 0.005), -0)).toBe(false);
  });

  it("is signed, smoothed, clamped and rounded", () => {
    const scores = Array.from({ length: 5 }, () => Array(5).fill(0));
    scores[2][2] = 50; // absurdly bad -> clamped
    scores[0][0] = -1;
    const d = computeDeltas(cls(scores), DEFAULT_CORRECTION);
    expect(d[2][2]).toBe(0.1);
    expect(d[2][1]).toBeGreaterThan(0); // smoothing spreads to neighbours
    expect(d[0][0]).toBeLessThan(0);
    expect(d[4][4]).toBe(0);
    for (const v of d.flat()) expect(Math.abs(v)).toBeLessThanOrEqual(0.1);
  });

  it("ignores OK cells", () => {
    const d = computeDeltas(cls([[0.2, 0.1, -0.2], [0, 0, 0], [0, 0, 0]]), DEFAULT_CORRECTION);
    expect(d.flat().every((v) => v === 0)).toBe(true);
  });

  it("applyDeltas adds and checks size", () => {
    const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));
    const d = mesh.points.map((r) => r.map(() => 0.01));
    expect(applyDeltas(mesh, d).points[0][0]).toBeCloseTo(mesh.points[0][0] + 0.01, 9);
    expect(() => applyDeltas(mesh, [[0]])).toThrow(/does not match/);
  });
});

describe("history / calibration", () => {
  it("measures the applied change from the meshes and fits mm per unit", () => {
    const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));
    const prevScores = mesh.points.map((row, r) => row.map((_, c) => (r > 10 ? -2 : c < 2 ? 1.5 : 0)));
    const trueMm = 0.03; // per unit
    // the user applied 0.02 mm per unit of the previous score...
    const applied = prevScores.map((row) => row.map((s) => s * 0.02));
    const next = { ...mesh, points: mesh.points.map((row, r) => row.map((v, c) => v + applied[r][c])) };
    // ...and each mm fixed 1/trueMm units of badness
    const nowScores = prevScores.map((row, r) => row.map((s, c) => s - applied[r][c] / trueMm));
    const session: Session = { name: "t", created: "", iterations: [] };
    const fake = {
      classification: cls(prevScores),
      corners: { frontLeft: { x: 0, y: 1 }, frontRight: { x: 1, y: 1 }, backRight: { x: 1, y: 0 }, backLeft: { x: 0, y: 0 } },
      deltas: applied,
      mesh: serializeMesh(next),
      options: DEFAULT_CORRECTION,
    } as unknown as CorrectResult;
    const prev = makeIteration(session, { timestamp: "t", inputMesh: serializeMesh(mesh), photo: "p.jpg", rotation: 0, flip: false, result: fake });
    expect(prev.index).toBe(1);
    const cmp = compareWithPrevious(prev, mesh, next, nowScores, "backlit")!;
    expect(cmp.samples).toBeGreaterThan(20);
    expect(cmp.mmPerUnit!).toBeCloseTo(trueMm, 3);
    expect(cmp.improved).toBeGreaterThan(0);
    expect(cmp.worsened).toBe(0);
    // different photo mode -> no comparison
    expect(compareWithPrevious(prev, mesh, next, nowScores, "on-bed")).toBeNull();
    // nothing applied -> no calibration
    expect(compareWithPrevious(prev, mesh, mesh, nowScores, "backlit")!.mmPerUnit).toBeNull();
  });
});
