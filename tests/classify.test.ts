import { describe, expect, it } from "bun:test";
import { analyse, correctMesh, parseMeshText } from "@/core/correct";
import { detectCorners } from "@/core/corners";
import type { SheetCorners } from "@/core/geometry";
import type { Classification } from "@/core/types";
import { GROUND_TRUTH, cellsOf, inAnyRegion } from "./helpers/groundTruth";
import { fixtureBytes, fixtureImage, fixtureText } from "./helpers/fixtures";

/** Minimum share of cells per labelled region the classifier must agree with. */
const MIN_REGION = 0.7;
/** Minimum share over all labelled cells of a photo. */
const MIN_OVERALL = 0.8;

function agreement(file: string, cl: Classification) {
  const gt = GROUND_TRUTH[file];
  const report: Record<string, number> = {};
  let hit = 0;
  let total = 0;
  for (const reg of gt.regions) {
    const cells = cellsOf(reg);
    const ok = cells.filter(([r, c]) => cl.cells[r][c].cls === reg.expect).length;
    report[reg.name] = ok / cells.length;
    hit += ok;
    total += cells.length;
  }
  if (gt.restOk) {
    let ok = 0;
    let n = 0;
    for (let r = 0; r < cl.rows; r++)
      for (let c = 0; c < cl.cols; c++) {
        if (inAnyRegion(gt.regions, r, c)) continue;
        n++;
        if (cl.cells[r][c].cls === "ok") ok++;
      }
    report["rest OK"] = ok / n;
    hit += ok;
    total += n;
  }
  report.overall = hit / total;
  return report;
}

function classify(file: string, corners?: SheetCorners) {
  const gt = GROUND_TRUTH[file];
  const img = fixtureImage(file);
  const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));
  return analyse(img, mesh, gt.mode, corners ?? detectCorners(img, gt.mode));
}

function jitter(c: SheetCorners, d: number): SheetCorners {
  return {
    frontLeft: { x: c.frontLeft.x + d, y: c.frontLeft.y - d },
    frontRight: { x: c.frontRight.x - d, y: c.frontRight.y + d },
    backRight: { x: c.backRight.x + d, y: c.backRight.y + d },
    backLeft: { x: c.backLeft.x - d, y: c.backLeft.y - d },
  };
}

describe("classifier vs owner ground truth", () => {
  for (const file of Object.keys(GROUND_TRUTH)) {
    it(`${file}: agrees on the labelled regions`, () => {
      const rep = agreement(file, classify(file));
      console.log(file, Object.fromEntries(Object.entries(rep).map(([k, v]) => [k, `${Math.round(v * 100)}%`])));
      for (const [name, v] of Object.entries(rep)) {
        if (name === "overall") expect(v).toBeGreaterThanOrEqual(MIN_OVERALL);
        else if (v < MIN_REGION) throw new Error(`${file} / ${name}: only ${Math.round(v * 100)}% agreement`);
      }
    });

    it(`${file}: still agrees with corners off by ~10 px`, () => {
      const gt = GROUND_TRUTH[file];
      const base = detectCorners(fixtureImage(file), gt.mode);
      const rep = agreement(file, classify(file, jitter(base, 10)));
      expect(rep.overall).toBeGreaterThanOrEqual(MIN_OVERALL - 0.05);
    });
  }

  it("backlit: the strongest-gap spots are local hot spots", () => {
    const cl = classify("test7-phone-backlit.jpg");
    const mean = (rows: [number, number], cols: [number, number]) => {
      const cells = cellsOf({ name: "", expect: "too_high", rows, cols });
      return cells.reduce((a, [r, c]) => a + cl.cells[r][c].score, 0) / cells.length;
    };
    // (14-15, 5-7) is far worse than the back band as a whole
    expect(mean([14, 15], [5, 7])).toBeLessThan(1.5 * mean([11, 15], [0, 12]));
    // (12-13, 10-11) is worse than its own part of the band (cols 8-12)
    expect(mean([12, 13], [10, 11])).toBeLessThan(mean([11, 15], [8, 12]));
  });
});

describe("correctMesh on test7 (backlit)", () => {
  const res = correctMesh({
    meshText: fixtureText("mesh-test7.cfg"),
    image: fixtureBytes("test7-phone-backlit.jpg"),
    mode: "backlit",
  });

  it("returns a valid, conservative correction", () => {
    const out = parseMeshText(res.mesh);
    const inp = parseMeshText(fixtureText("mesh-test7.cfg"));
    expect(out.points.length).toBe(16);
    for (let r = 0; r < 16; r++)
      for (let c = 0; c < 16; c++) {
        const d = res.deltas[r][c];
        expect(Math.abs(d)).toBeLessThanOrEqual(0.1 + 1e-9);
        expect(Math.abs(Math.round(d / 0.005) * 0.005 - d)).toBeLessThan(1e-9);
        expect(out.points[r][c]).toBeCloseTo(inp.points[r][c] + d, 6);
      }
    // back band lowered, left/front-left raised
    expect(res.deltas[14][6]).toBeLessThan(0);
    expect(res.deltas[6][0]).toBeGreaterThan(0);
    expect(res.deltas[0][2]).toBeGreaterThan(0);
    expect(res.annotatedPng.subarray(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  it("points the same way as the hand-made test7 -> test8 correction", () => {
    const t7 = parseMeshText(fixtureText("mesh-test7.cfg"));
    const t8 = parseMeshText(fixtureText("mesh-test8.cfg"));
    let both = 0;
    let agree = 0;
    for (let r = 0; r < 16; r++)
      for (let c = 0; c < 16; c++) {
        const human = t8.points[r][c] - t7.points[r][c];
        const ours = res.deltas[r][c];
        if (Math.abs(human) < 1e-6 || ours === 0) continue;
        both++;
        if (Math.sign(human) === Math.sign(ours)) agree++;
      }
    expect(both).toBeGreaterThan(30);
    expect(agree / both).toBeGreaterThanOrEqual(0.9);
  });
});
