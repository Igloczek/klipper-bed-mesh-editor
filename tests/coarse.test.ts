import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseMeshText } from "@/core/correct";
import { coarseName, generateCoarseLayout, parseCoarseName, validateCoarseLayout } from "@/core/ladder/coarse";
import { analyzeCoarse } from "@/core/ladder/coarseAnalyze";
import { LADDER_TAG, LineClassifier, prepareLadderGcode } from "@/core/ladder/gcode";
import { coarse3mf, COARSE_PATCH_SETTINGS, unzipStore } from "@/core/ladder/threemf";
import { fixtureText } from "./helpers/fixtures";
import { DEFAULT_COARSE_CORNERS, renderCoarsePhoto } from "./helpers/coarseSynth";

setDefaultTimeout(120_000);

const layout = generateCoarseLayout({ bedX: 245, bedY: 245 });

describe("coarse layout", () => {
  it("defaults: 11 patches -0.30..+0.20 in 0.05 steps, 0.4 mm layer, printed in ascending order", () => {
    expect(layout.patches.map((p) => p.offset)).toEqual([-0.3, -0.25, -0.2, -0.15, -0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2]);
    expect(layout.params.layerHeight).toBe(0.4);
    expect(layout.patches.map((p) => p.rank)).toEqual(layout.patches.map((_, i) => i));
    expect(layout.patches[0].name).toBe("C00_m30");
    expect(parseCoarseName("C10_p20")).toEqual({ rank: 10, offset: 0.2 });
    expect(coarseName(3, -0.15)).toBe("C03_m15");
  });

  it("centred on the bed, with gaps; the four lowest offsets hold the corners; the notch is inside the rank-0 patch", () => {
    const b = layout.block;
    expect((b.x0 + b.x1) / 2).toBeCloseTo(122.5, 6);
    expect((b.y0 + b.y1) / 2).toBeCloseTo(122.5, 6);
    expect(b.x1 - b.x0).toBeLessThan(100); // central area only
    const corners = layout.patches.filter((p) => (p.col === 0 || p.col === layout.cols - 1) && (p.row === 0 || p.row === layout.rows - 1));
    expect(corners.map((p) => p.rank).sort()).toEqual([0, 1, 2, 3]);
    expect(layout.patches[0]).toMatchObject({ col: 0, row: 0 });
    for (const p of layout.patches)
      for (const q of layout.patches) {
        if (p === q) continue;
        const sep = Math.max(q.rect.x0 - p.rect.x1, p.rect.x0 - q.rect.x1, q.rect.y0 - p.rect.y1, p.rect.y0 - q.rect.y1);
        expect(sep).toBeGreaterThanOrEqual(layout.params.gap - 1e-9);
      }
    const n = layout.notch;
    const r = layout.patches[0].rect;
    expect(n.x1).toBe(r.x1);
    expect(n.y1).toBe(r.y1); // inner (back-right) corner: the block's outline stays a full rectangle
  });

  it("refuses a range that would drive the nozzle into the bed", () => {
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, layerHeight: 0.2 })).toThrow(/above the bed/);
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, layerHeight: 0.2, offsets: [-0.12, -0.06, 0, 0.06, 0.12] })).not.toThrow();
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, offsets: [-0.35, 0, 0.1, 0.2] })).toThrow(/exceeds/);
  });

  it("validates a layout by regenerating it", () => {
    expect(validateCoarseLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
    const bad = JSON.parse(JSON.stringify(layout));
    bad.patches[3].offset = 0.05;
    expect(() => validateCoarseLayout(bad)).toThrow(/does not match/);
  });

  it("3MF: one object per patch in print order, one layer, no brim, layout embedded", () => {
    const files = unzipStore(coarse3mf(layout));
    const model = new TextDecoder().decode(files.get("3D/3dmodel.model"));
    expect([...model.matchAll(/<object id="\d+" name="([^"]+)"/g)].map((m) => m[1])).toEqual(layout.patches.map((p) => p.name));
    expect(model).toContain(`z="0.4"`);
    const cfg = new TextDecoder().decode(files.get("Metadata/model_settings.config"));
    expect(cfg.match(/key="brim_type" value="no_brim"/g)!.length).toBe(layout.patches.length);
    expect(COARSE_PATCH_SETTINGS.elefant_foot_compensation).toBe("0");
    expect(JSON.parse(new TextDecoder().decode(files.get("Metadata/coarse_layout.json")))).toEqual(layout);
  });
});

describe("coarse analysis (synthetic photos)", () => {
  const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));
  for (const truth of [-0.17, -0.08, 0, 0.12]) {
    it(`backlit, hand-placed pieces: global error ${truth} -> picks it (within 0.015 mm)`, () => {
      const r = analyzeCoarse({ image: renderCoarsePhoto(layout, truth, { jitterMm: 1, seed: 2 }), layout, mode: "backlit", mesh, annotate: false });
      expect(r.status).toBe("ok");
      expect(Math.abs(r.bestOffset - truth)).toBeLessThanOrEqual(0.015);
      expect(r.confidence).toBeGreaterThanOrEqual(0.5);
    });
  }
  for (const truth of [-0.17, 0.12]) {
    it(`on the bed (camera, corners given): ${truth} -> within 0.035 mm`, () => {
      const r = analyzeCoarse({ image: renderCoarsePhoto(layout, truth, { mode: "on-bed" }), layout, mode: "on-bed", corners: DEFAULT_COARSE_CORNERS, annotate: false });
      expect(r.status).toBe("ok");
      expect(Math.abs(r.bestOffset - truth)).toBeLessThanOrEqual(0.035);
    });
  }
  it("too high: most patches missing, still a reading; the action lowers the nozzle (position_endstop up, mesh down)", () => {
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.17), layout, mode: "backlit", mesh, annotate: false });
    expect(r.patches.filter((p) => p.state === "missing").length).toBeGreaterThanOrEqual(5);
    expect(r.patches.filter((p) => p.state === "missing").every((p) => p.offset > -0.05)).toBe(true);
    expect(r.nozzle).toBe("too_high");
    expect(r.action.correction).toBeCloseTo(r.bestOffset, 6);
    expect(r.action.positionEndstopDelta).toBeCloseTo(-r.bestOffset, 6);
    expect(r.action.positionEndstopDelta).toBeGreaterThan(0);
    const shifted = parseMeshText(r.mesh!);
    expect(shifted.points[3][5] - mesh.points[3][5]).toBeCloseTo(r.bestOffset, 5);
  });
  it("beyond the tested range -> out_of_range with a lower bound", () => {
    const image = renderCoarsePhoto(layout, -0.36, { missingAt: 0.2 });
    // Corner patches are torn too: automatic corners must not guess, the corners of the block are needed.
    const auto = analyzeCoarse({ image, layout, mode: "backlit", annotate: false });
    expect(auto.status).toBe("uncertain");
    expect(auto.action.correction).toBe(0);
    const r = analyzeCoarse({ image, layout, mode: "backlit", corners: DEFAULT_COARSE_CORNERS, annotate: false });
    expect(r.status).toBe("out_of_range");
    expect(r.direction).toBe("lower");
    expect(r.action.atLeast).toBe(true);
    expect(r.bestOffset).toBeCloseTo(-0.3, 6);
  });
  it("nothing within 0.025 mm -> no global change", () => {
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, 0, { seed: 4 }), layout, mode: "backlit", annotate: false });
    expect(r.nozzle).toBe("ok");
    expect(r.action.correction).toBe(0);
  });
  it("a photo rotated by 180° is turned back by the fiducial", () => {
    const c = DEFAULT_COARSE_CORNERS;
    const rotated = { frontLeft: c.backRight, frontRight: c.backLeft, backRight: c.frontLeft, backLeft: c.frontRight };
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.08, { corners: rotated }), layout, mode: "backlit", annotate: false });
    expect(r.orientation.flipped).toBe("xy");
    expect(Math.abs(r.bestOffset + 0.08)).toBeLessThanOrEqual(0.015);
  });
  it("a photo rotated by 90° (no rotation given) is not read: the outline has the wrong aspect", () => {
    // Front of the block at the left of the image: the block is taller than wide in the photo.
    const rot90 = { frontLeft: { x: 420, y: 1350 }, backLeft: { x: 1230, y: 1340 }, backRight: { x: 1240, y: 250 }, frontRight: { x: 400, y: 260 } };
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.08, { corners: rot90 }), layout, mode: "backlit", annotate: false });
    expect(r.status).toBe("uncertain");
    expect(r.action.correction).toBe(0);
    expect(r.suggestion).toMatch(/outline/);
  });
  // Too close: the lowest patches print nothing, or weld to the bed and tear when peeled. They are the
  // corner and fiducial patches, so automatic corners must never turn that into a confident wrong answer.
  for (const truth of [0.05, 0.1, 0.15, 0.2, 0.25]) {
    it(`too close by ${truth} with the lowest patches gone: auto corners never give a wrong sign, manual corners read it`, () => {
      for (const seed of [2, 5]) {
        const image = renderCoarsePhoto(layout, truth, { jitterMm: 1, seed, closeMissingAt: 0.3 });
        const auto = analyzeCoarse({ image, layout, mode: "backlit", annotate: false });
        if (auto.status !== "uncertain") expect(Math.abs(auto.action.correction - truth)).toBeLessThanOrEqual(0.05);
        expect(auto.action.correction).toBeGreaterThanOrEqual(0);
        const manual = analyzeCoarse({ image, layout, mode: "backlit", corners: DEFAULT_COARSE_CORNERS, annotate: false });
        expect(manual.status).not.toBe("uncertain");
        expect(manual.nozzle).toBe("too_close");
        expect(Math.abs(manual.bestOffset - truth)).toBeLessThanOrEqual(truth > 0.2 ? 0.05 : 0.015);
        expect(manual.patches.some((p) => p.ignored)).toBe(true);
        expect(manual.suggestion).toMatch(/too CLOSE/);
      }
    });
  }
  it("missing corner patches (rank 1-3) with auto corners: uncertain, not a wrong sign", () => {
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, 0.1, { jitterMm: 1, seed: 2, dropRanks: [1, 2, 3] }), layout, mode: "backlit", annotate: false });
    expect(r.status).toBe("uncertain");
    expect(r.action.correction).toBe(0);
  });
  it("small custom layout (5 offsets, 3×2): a missing corner patch never flips the sign", () => {
    const small = generateCoarseLayout({ bedX: 245, bedY: 245, offsets: [-0.2, -0.1, 0, 0.1, 0.2] });
    for (const truth of [-0.12, -0.05, 0, 0.1]) {
      const r = analyzeCoarse({ image: renderCoarsePhoto(small, truth, { jitterMm: 1, seed: 2 }), layout: small, mode: "backlit", annotate: false });
      if (r.status !== "uncertain") expect(Math.abs(r.bestOffset - truth)).toBeLessThanOrEqual(0.05);
      const m = analyzeCoarse({ image: renderCoarsePhoto(small, truth, { jitterMm: 1, seed: 2 }), layout: small, mode: "backlit", corners: DEFAULT_COARSE_CORNERS, annotate: false });
      expect(m.status).not.toBe("uncertain");
      expect(Math.abs(m.bestOffset - truth)).toBeLessThanOrEqual(0.05);
    }
  });
  it("on-bed photos need corners", () => {
    expect(() => analyzeCoarse({ image: renderCoarsePhoto(layout, 0, { mode: "on-bed", width: 300, height: 250 }), layout, mode: "on-bed" })).toThrow(/corners/);
  });
});

/** Orca-like single-layer G-code of the coarse test (comment labels), objects in `order`. */
function coarseGcode(order = layout.patches.map((p) => p.name), z = 0.4) {
  const out = ["; EXECUTABLE_BLOCK_START", "START_PRINT", "M83", ";LAYER_CHANGE", `;Z:${z}`, `G1 Z${z} F720`];
  order.forEach((n, i) => {
    const p = layout.patches.find((q) => q.name === n)!;
    out.push(`; printing object ${n} id:${i} copy 0`, "G1 E-.8 F1800", `G1 X${p.rect.x0 + 1} Y${p.rect.y0 + 1} F30000`, "G1 E.8 F1800");
    out.push(`G1 X${p.rect.x1 - 1} Y${p.rect.y0 + 1} E.5`, `G1 X${p.rect.x1 - 1} Y${p.rect.y1 - 1} E.5`, `G1 X${p.rect.x0 + 3} Y${p.rect.y0 + 3} F30000`, `G1 X${p.rect.x0 + 3} Y${p.rect.y1 - 3} E.5`);
    out.push(`; stop printing object ${n} id:${i} copy 0`, "G1 E-.8 F1800", ";WIPE_START", `G1 X${p.rect.x0 + 3} Y${p.rect.y1 - 6}`, ";WIPE_END");
  });
  out.push("END_PRINT", "; EXECUTABLE_BLOCK_END", "");
  return out.join("\n");
}

describe("coarse G-code (always fail-safe)", () => {
  it("each patch at its offset, every travel between patches 1 mm above the highest offset, sum 0", () => {
    const r = prepareLadderGcode(coarseGcode(), layout);
    expect(r.failSafe).toBe(true);
    expect(r.hop).toBe(1);
    expect(r.lift).toBeCloseTo(1.2, 6);
    expect(r.printOrder).toEqual(layout.patches.map((p) => p.name));
    let cur = 0;
    let inside: number | null = null;
    let last: number | null = null;
    const cls = new LineClassifier();
    let travelsBetween = 0;
    for (const line of r.gcode.split("\n")) {
      const m = line.includes(LADDER_TAG) ? /Z_ADJUST=(\S+)/.exec(line) : null;
      if (m) {
        cur += Math.round(Number(m[1]) * 1000);
        continue;
      }
      const s = /^; printing object (\S+)/.exec(line);
      if (s) inside = Math.round(layout.patches.find((p) => p.name === s[1])!.offset * 1000);
      if (/^; stop printing/.test(line)) inside = null;
      const k = cls.classify(line);
      if (k === "extrude") {
        expect(cur).toBe(inside!);
        last = inside;
      } else if (k === "travel" && last !== null && inside === null && !/WIPE/.test(line)) {
        travelsBetween++;
        expect(cur).toBe(1200);
      }
    }
    expect(travelsBetween).toBeGreaterThan(0);
    expect(cur).toBe(0);
  });
  it("real OrcaSlicer slice (Vyper profile, first layer 0.4, Intra-layer order = As object list)", () => {
    const input = fixtureText("coarse-orca-labels.gcode");
    const r = prepareLadderGcode(input, layout);
    expect(r.printOrder).toEqual(layout.patches.map((p) => p.name));
    expect(r.firstLayerZ).toBeCloseTo(0.4, 6);
    expect(r.lift).toBeCloseTo(1.2, 6);
    expect(r.resetBeforeEndGcode).toBe(true);
    // Only tagged lines are added.
    expect(r.gcode.split("\n").filter((l) => !l.includes(LADDER_TAG)).join("\n")).toBe(input);
    let cur = 0;
    let inside: number | null = null;
    let lifts = 0;
    const cls = new LineClassifier();
    for (const line of r.gcode.split("\n")) {
      const m = line.includes(LADDER_TAG) ? /Z_ADJUST=(\S+)/.exec(line) : null;
      if (m) {
        cur += Math.round(Number(m[1]) * 1000);
        if (cur === 1200) lifts++;
        expect(cur).toBeLessThanOrEqual(1200);
        continue;
      }
      const s = /^; printing object (\S+)/.exec(line);
      if (s) inside = Math.round(layout.patches.find((p) => p.name === s[1])!.offset * 1000);
      if (cls.classify(line) === "extrude") expect(cur).toBe(inside ?? 0); // every patch at its own offset (skirt at 0), never at the lift
    }
    expect(lifts).toBe(layout.patches.length); // lifted before every next patch, and before the end
    expect(cur).toBe(0);
  });
  it("refuses patches printed out of order (Orca's default intra-layer order)", () => {
    const shuffled = layout.patches.map((p) => p.name);
    [shuffled[2], shuffled[7]] = [shuffled[7], shuffled[2]];
    expect(() => prepareLadderGcode(coarseGcode(shuffled), layout)).toThrow(/As object list/);
  });
  it("refuses a slice at the wrong first-layer height (the -0.30 patch would hit the bed)", () => {
    expect(() => prepareLadderGcode(coarseGcode(undefined, 0.2), layout)).toThrow(/First layer height|first layer/);
  });
});
