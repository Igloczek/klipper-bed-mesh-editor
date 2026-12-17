import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseMeshText } from "@/core/correct";
import { applyHomography, solveHomography, type SheetCorners } from "@/core/geometry";
import type { RgbaImage } from "@/core/image";
import { coarseName, generateCoarseLayout, LINK_MIN_CONTACT, LINK_MIN_STEP, LINK_OVERLAP, parseCoarseName, validateCoarseLayout, type CoarseLayout } from "@/core/ladder/coarse";
import { analyzeCoarse } from "@/core/ladder/coarseAnalyze";
import { LADDER_TAG, LineClassifier, prepareLadderGcode } from "@/core/ladder/gcode";
import { coarse3mf, COARSE_PATCH_SETTINGS, unzipStore } from "@/core/ladder/threemf";
import { fixtureImage, fixtureText } from "./helpers/fixtures";
import { renderCoarsePhoto, synthCorners } from "./helpers/coarseSynth";

setDefaultTimeout(120_000);

const layout = generateCoarseLayout({ bedX: 245, bedY: 245 });
const corners = synthCorners(layout);
/** The v1.4.0 layout of the first real print (loose patches, 0.4 mm layer, -0.30..+0.20). */
const layoutV1 = validateCoarseLayout(fixtureText("coarse1-layout.json"));

describe("coarse layout", () => {
  it("defaults: 9 patches -0.20..+0.20 in 0.05 steps, 0.3 mm layer, linked, printed in ascending order", () => {
    expect(layout.version).toBe(2);
    expect(layout.patches.map((p) => p.offset)).toEqual([-0.2, -0.15, -0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2]);
    expect(layout.params.layerHeight).toBe(0.3);
    expect(layout.params.links).toBe(true);
    expect([layout.cols, layout.rows]).toEqual([3, 3]);
    expect(layout.patches.map((p) => p.rank)).toEqual(layout.patches.map((_, i) => i));
    expect(layout.patches[0].name).toBe("C00_m20");
    expect(parseCoarseName("C08_p20")).toEqual({ rank: 8, offset: 0.2 });
    expect(coarseName(3, -0.15)).toBe("C03_m15");
  });

  it("centred on the bed, with gaps; the four lowest offsets hold the corners; the notch is inside the rank-0 patch", () => {
    const b = layout.block;
    expect((b.x0 + b.x1) / 2).toBeCloseTo(122.5, 6);
    expect((b.y0 + b.y1) / 2).toBeCloseTo(122.5, 6);
    expect(b.x1 - b.x0).toBeLessThan(100); // central area only
    const cornerCells = layout.patches.filter((p) => (p.col === 0 || p.col === layout.cols - 1) && (p.row === 0 || p.row === layout.rows - 1));
    expect(cornerCells.map((p) => p.rank).sort()).toEqual([0, 1, 2, 3]);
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

  it("links: one tab per neighbouring pair whose offsets differ by LINK_MIN_STEP..layer-LINK_MIN_CONTACT, owned by the higher (later printed) patch, landing on the lower one; one connected sheet", () => {
    const byName = new Map(layout.patches.map((p) => [p.name, p]));
    let pairs = 0;
    for (const a of layout.patches)
      for (const b of layout.patches) {
        const rise = Math.round((b.offset - a.offset) * 1000) / 1000;
        if (rise > 0 && Math.abs(a.col - b.col) + Math.abs(a.row - b.row) === 1 && rise >= LINK_MIN_STEP && rise <= layout.params.layerHeight - LINK_MIN_CONTACT + 1e-9) pairs++;
      }
    expect(layout.links.length).toBe(pairs);
    expect(pairs).toBe(9); // of 12 neighbouring pairs: 0.25, 0.30, 0.35 apart cannot bond on a 0.3 layer
    const inter = (r: { x0: number; x1: number; y0: number; y1: number }, q: typeof r) => Math.max(0, Math.min(r.x1, q.x1) - Math.max(r.x0, q.x0)) * Math.max(0, Math.min(r.y1, q.y1) - Math.max(r.y0, q.y0));
    for (const l of layout.links) {
      const owner = byName.get(l.owner)!;
      const onto = byName.get(l.onto)!;
      expect(owner.offset).toBeGreaterThan(onto.offset); // printed later, at a higher nozzle: lands ON the lower patch
      // Neither ploughing through the lower patch's plastic nor missing its top.
      expect(owner.offset - onto.offset).toBeGreaterThanOrEqual(LINK_MIN_STEP - 1e-9);
      expect(owner.offset - onto.offset).toBeLessThanOrEqual(layout.params.layerHeight - LINK_MIN_CONTACT + 1e-9);
      // Spans the gap, overlaps the lower patch by LINK_OVERLAP, touches the owner, misses the notch.
      const along = Math.abs(owner.col - onto.col) === 1 ? "x" : "y";
      const len = along === "x" ? l.rect.x1 - l.rect.x0 : l.rect.y1 - l.rect.y0;
      expect(len).toBeCloseTo(layout.params.gap + LINK_OVERLAP, 6);
      expect(inter(l.rect, onto.rect)).toBeGreaterThan(0);
      expect(inter(l.rect, layout.notch)).toBe(0);
      for (const p of layout.patches) if (p !== owner && p !== onto) expect(inter(l.rect, p.cell)).toBe(0);
    }
    // Connected: every patch reaches every other through tabs.
    const seen = new Set([layout.patches[0].name]);
    for (let k = 0; k < layout.patches.length; k++)
      for (const l of layout.links) if (seen.has(l.owner) || seen.has(l.onto)) (seen.add(l.owner), seen.add(l.onto));
    expect(seen.size).toBe(layout.patches.length);
  });

  it("links: refuses offsets that cannot form one sheet (too close together, or too far apart for the layer)", () => {
    const tight = [-0.2, -0.199, -0.198, -0.197, -0.196, -0.195, -0.194, -0.193, -0.192];
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, offsets: tight })).toThrow(/cannot be linked/);
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, offsets: tight, links: false })).not.toThrow();
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, offsets: [-0.1, 0, 0.1, 0.2, 0.3], layerHeight: 0.2 })).toThrow(/cannot be linked/);
  });

  it("refuses a range that would drive the nozzle into the bed", () => {
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, offsets: [-0.25, -0.1, 0, 0.1] })).toThrow(/above the bed/);
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, layerHeight: 0.4, offsets: [-0.3, -0.1, 0, 0.1] })).not.toThrow();
    expect(() => generateCoarseLayout({ bedX: 245, bedY: 245, layerHeight: 0.4, offsets: [-0.35, 0, 0.1, 0.2] })).toThrow(/exceeds/);
  });

  it("validates a layout by regenerating it; v1.4.0 (v1, loose) layouts still validate", () => {
    expect(validateCoarseLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
    const bad = JSON.parse(JSON.stringify(layout));
    bad.patches[3].offset = 0.05;
    expect(() => validateCoarseLayout(bad)).toThrow(/does not match/);
    const tab = JSON.parse(JSON.stringify(layout));
    tab.links[0].rect.x0 -= 1;
    expect(() => validateCoarseLayout(tab)).toThrow(/does not match/);
    expect(layoutV1.version).toBe(1);
    expect(layoutV1.links).toEqual([]);
    expect(layoutV1.patches.length).toBe(11);
    const v1bad = JSON.parse(fixtureText("coarse1-layout.json"));
    v1bad.params.links = true;
    expect(() => validateCoarseLayout(v1bad)).toThrow(/does not match/);
  });

  it("3MF: one object per patch (tabs included) in print order, one 0.3 mm layer, no brim, layout embedded", () => {
    const files = unzipStore(coarse3mf(layout));
    const model = new TextDecoder().decode(files.get("3D/3dmodel.model"));
    expect([...model.matchAll(/<object id="\d+" name="([^"]+)"/g)].map((m) => m[1])).toEqual(layout.patches.map((p) => p.name));
    expect(model).toContain(`z="0.3"`);
    const cfg = new TextDecoder().decode(files.get("Metadata/model_settings.config"));
    expect(cfg.match(/key="brim_type" value="no_brim"/g)!.length).toBe(layout.patches.length);
    expect(COARSE_PATCH_SETTINGS.elefant_foot_compensation).toBe("0");
    expect(JSON.parse(new TextDecoder().decode(files.get("Metadata/coarse_layout.json")))).toEqual(layout);
    // The top patch's object reaches beyond its body (its tabs).
    const objs = [...model.matchAll(/<object id="\d+" name="([^"]+)" type="model">(.*?)<\/object>/gs)];
    const last = objs.find((m) => m[1] === layout.patches[layout.patches.length - 1].name)![2];
    const xs = [...last.matchAll(/<vertex x="([-\d.]+)" y="([-\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const span = Math.max(...xs.map((v) => Math.max(Math.abs(v[0]), Math.abs(v[1]))));
    expect(span).toBeCloseTo(layout.params.patchSize / 2 + layout.params.gap + LINK_OVERLAP, 6);
  });
});

/** Corners shifted by up to ±j px (hand-placed). */
function jitter(c: SheetCorners, j: number, seed: number): SheetCorners {
  let k = seed;
  const rnd = () => ((k = (k * 16807) % 2147483647), k / 2147483647 - 0.5);
  return Object.fromEntries(Object.entries(c).map(([n, p]) => [n, { x: p.x + rnd() * 2 * j, y: p.y + rnd() * 2 * j }])) as unknown as SheetCorners;
}

describe("coarse analysis: real photos of the first coarse print (v1.4.0, 2026-12-17)", () => {
  // Owner's reading: -0.10 and -0.15 are the smoothest; -0.20..-0.30 show squish ridges/grooves;
  // 0.00..+0.15 separated lines and wavy, pulled-in edges (too high); +0.20 did not stick.
  // So the nozzle was too HIGH by ~0.12 mm (the morning's ladder: gaps, peeling).
  const phone = fixtureImage("coarse1-onbed-phone.jpg");
  const phoneCorners: SheetCorners = { frontLeft: { x: 100, y: 906 }, frontRight: { x: 1166, y: 906 }, backRight: { x: 1162, y: 115 }, backLeft: { x: 117, y: 117 } };
  it("phone photo on the bed, top-down (12 px/mm): too HIGH by ~0.12 (smoothest -0.10/-0.15), +0.20 missing", () => {
    const r = analyzeCoarse({ image: phone, layout: layoutV1, mode: "on-bed", corners: phoneCorners, annotate: false });
    expect(r.status).toBe("ok");
    expect(r.nozzle).toBe("too_high");
    expect(r.bestOffset).toBeGreaterThanOrEqual(-0.15);
    expect(r.bestOffset).toBeLessThanOrEqual(-0.08);
    expect(r.confidence).toBeGreaterThanOrEqual(0.5);
    expect(r.action.positionEndstopDelta).toBeGreaterThan(0); // raise position_endstop = lower the nozzle
    expect(r.resolution.readable).toBe(true);
    expect(r.patches.find((p) => p.offset === 0.2)!.state).toBe("missing");
    const smooth = [...r.patches].filter((p) => p.texture !== undefined).sort((a, b) => a.texture! - b.texture!).slice(0, 2).map((p) => p.offset);
    expect(smooth.sort((a, b) => a - b)).toEqual([-0.15, -0.1]);
  });
  it("phone photo: hand-placed corners off by up to ±20 px (~1.6 mm) give the same reading", () => {
    for (const seed of [3, 7, 11, 19, 23]) {
      const r = analyzeCoarse({ image: phone, layout: layoutV1, mode: "on-bed", corners: jitter(phoneCorners, 20, seed), annotate: false });
      expect(r.nozzle).toBe("too_high");
      expect(Math.abs(r.bestOffset + 0.12)).toBeLessThanOrEqual(0.04);
    }
  });
  // Council round 1 found these confident wrong signs; each must now be refused or read right.
  const blockH = solveHomography(
    [
      { x: layoutV1.block.x0, y: layoutV1.block.y0 },
      { x: layoutV1.block.x1, y: layoutV1.block.y0 },
      { x: layoutV1.block.x1, y: layoutV1.block.y1 },
      { x: layoutV1.block.x0, y: layoutV1.block.y1 },
    ],
    [phoneCorners.frontLeft, phoneCorners.frontRight, phoneCorners.backRight, phoneCorners.backLeft],
  )!;
  /** The phone photo with one patch box-blurred (radius r px): defocus, a smudge, glare. */
  function blurPatch(name: string, r: number): RgbaImage {
    const p = layoutV1.patches.find((q) => q.name === name)!;
    const pts = [
      { x: p.rect.x0, y: p.rect.y0 },
      { x: p.rect.x1, y: p.rect.y1 },
    ].map((q) => applyHomography(blockH, q));
    const [x0, x1] = [Math.round(Math.min(pts[0].x, pts[1].x)), Math.round(Math.max(pts[0].x, pts[1].x))];
    const [y0, y1] = [Math.round(Math.min(pts[0].y, pts[1].y)), Math.round(Math.max(pts[0].y, pts[1].y))];
    const out: RgbaImage = { width: phone.width, height: phone.height, data: new Uint8Array(phone.data) };
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++)
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) sum += phone.data[((y + dy) * phone.width + x + dx) * 4 + c];
          out.data[(y * phone.width + x) * 4 + c] = sum / (2 * r + 1) ** 2;
        }
    return out;
  }
  it("phone photo with ONE patch blurred (looks smooth for the wrong reason): never too close, never 'no change'", () => {
    for (const p of layoutV1.patches) {
      if (p.offset === 0.2) continue; // missing on the print
      for (const r of [2, 4]) {
        const res = analyzeCoarse({ image: blurPatch(p.name, r), layout: layoutV1, mode: "on-bed", corners: phoneCorners, annotate: false });
        expect([res.nozzle, p.name, r]).toEqual([res.nozzle === "too_high" ? "too_high" : "unknown", p.name, r]);
        if (res.nozzle === "too_high") expect(Math.abs(res.bestOffset + 0.12)).toBeLessThanOrEqual(0.05);
      }
    }
  });
  it("phone photo with glare (a flash hotspot, or two neighbouring patches washed out): never too close, never 'no change'", () => {
    const edit = (f: (x: number, y: number, v: number) => number, region: number[]) => {
      const out: RgbaImage = { width: phone.width, height: phone.height, data: new Uint8Array(phone.data) };
      const [x0, y0, x1, y1] = region.map(Math.round);
      for (let y = Math.max(0, y0); y < Math.min(phone.height, y1); y++)
        for (let x = Math.max(0, x0); x < Math.min(phone.width, x1); x++)
          for (let c = 0; c < 3; c++) out.data[(y * phone.width + x) * 4 + c] = Math.min(255, f(x, y, phone.data[(y * phone.width + x) * 4 + c]));
      return out;
    };
    const boxOf = (name: string) => {
      const p = layoutV1.patches.find((q) => q.name === name)!;
      const a = applyHomography(blockH, { x: p.rect.x0, y: p.rect.y0 });
      const b = applyHomography(blockH, { x: p.rect.x1, y: p.rect.y1 });
      return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
    };
    const cases: RgbaImage[] = [];
    // Council round 2: a flash at (350, 550) read too close +0.135 at confidence 1.
    for (const [cx, cy] of [[350, 550], [550, 350], [950, 550], [550, 750]])
      cases.push(edit((x, y, v) => v + 120 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * 200 ** 2)), [cx - 600, cy - 600, cx + 600, cy + 600]));
    for (const pair of [["C07_p05", "C08_p10"], ["C08_p10", "C09_p15"], ["C06_p00", "C07_p05"]]) {
      let img = phone;
      for (const n of pair) {
        const base = img;
        const [x0, y0, x1, y1] = boxOf(n).map(Math.round);
        const out: RgbaImage = { width: base.width, height: base.height, data: new Uint8Array(base.data) };
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) out.data[(y * base.width + x) * 4 + c] = Math.min(255, base.data[(y * base.width + x) * 4 + c] * 0.3 + 200);
        img = out;
      }
      cases.push(img);
    }
    for (const image of cases) {
      const r = analyzeCoarse({ image, layout: layoutV1, mode: "on-bed", corners: phoneCorners, annotate: false });
      expect(r.nozzle === "too_close" || r.nozzle === "ok").toBe(false);
      if (r.nozzle === "too_high") expect(Math.abs(r.bestOffset + 0.12)).toBeLessThanOrEqual(0.05);
    }
  });
  it("phone photo: corners off by up to ±40-70 px (3-6 mm, an agent's guess) are refused or read right, never the wrong sign", () => {
    // Council round 2: corners ~4 mm off read too close +0.13 at confidence 1 (caught by the stability check).
    const r0 = analyzeCoarse({ image: phone, layout: layoutV1, mode: "on-bed", corners: { frontLeft: { x: 90.82, y: 932.44 }, frontRight: { x: 1143.38, y: 948.3 }, backRight: { x: 1117.97, y: 151.74 }, backLeft: { x: 85.16, y: 68.64 } }, annotate: false });
    expect(r0.nozzle === "too_close" || r0.nozzle === "ok").toBe(false);
    let read = 0;
    for (const j of [40, 55, 70])
      for (const seed of [2, 5, 8, 13, 21, 34, 55, 89]) {
        const r = analyzeCoarse({ image: phone, layout: layoutV1, mode: "on-bed", corners: jitter(phoneCorners, j, seed), annotate: false });
        expect(r.nozzle === "too_close" || r.nozzle === "ok").toBe(false);
        if (r.nozzle === "too_high") {
          read++;
          expect(Math.abs(r.bestOffset + 0.12)).toBeLessThanOrEqual(0.05);
        }
      }
    void read; // at 3-6 mm off most are refused (the ±1.5 mm stability check); ±20 px must still read (above)
    // Every corner shifted the same way by ~2.5 mm (30 px): a whole-block misregistration.
    for (const [dx, dy] of [[0, 30], [0, -30], [30, 0], [-30, 0]]) {
      const shifted = Object.fromEntries(Object.entries(phoneCorners).map(([n, q]) => [n, { x: q.x + dx, y: q.y + dy }])) as unknown as SheetCorners;
      const r = analyzeCoarse({ image: phone, layout: layoutV1, mode: "on-bed", corners: shifted, annotate: false });
      if (r.nozzle !== "unknown") expect([r.nozzle, Math.abs(r.bestOffset + 0.12) <= 0.05]).toEqual(["too_high", true]);
    }
  });
  it("printer camera snapshot (~2.4 px/mm on the block, lines not resolved): refuses, never a confident wrong sign", () => {
    // v1.4.0 read every patch as a "ridge" (PEI sparkle/JPEG noise) and said: too CLOSE by 0.17, confidence 0.78.
    const camCorners: SheetCorners = { frontLeft: { x: 85, y: 197 }, frontRight: { x: 462, y: 215 }, backRight: { x: 447, y: 63 }, backLeft: { x: 109, y: 49 } };
    for (const seed of [0, 5, 9]) {
      const r = analyzeCoarse({ image: fixtureImage("coarse1-onbed-camera.jpg"), layout: layoutV1, mode: "on-bed", corners: seed ? jitter(camCorners, 6, seed) : camCorners, annotate: false });
      expect(r.status).toBe("uncertain");
      expect(r.nozzle).toBe("unknown");
      expect(r.action.correction).toBe(0);
      expect(r.confidence).toBe(0);
      expect(r.resolution.readable).toBe(false);
      expect(r.suggestion).toMatch(/px per mm/);
    }
  });
});

describe("coarse analysis (synthetic photos, v2 linked sheet)", () => {
  const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));
  for (const mode of ["backlit", "on-bed"] as const)
    for (const truth of [-0.12, -0.08, 0.05, 0.12]) {
      it(`${mode}: global error ${truth} -> the smoothest patch (within 0.03 mm, right sign)`, () => {
        const image = renderCoarsePhoto(layout, truth, { mode, seed: 2 });
        const r = analyzeCoarse({ image, layout, mode, corners: mode === "on-bed" ? corners : undefined, mesh, annotate: false });
        expect(r.status).toBe("ok");
        expect(Math.abs(r.bestOffset - truth)).toBeLessThanOrEqual(0.03);
        expect(r.nozzle).toBe(truth < 0 ? "too_high" : "too_close");
        expect(r.confidence).toBeGreaterThanOrEqual(0.4);
      });
    }
  it("too high: the action lowers the nozzle (position_endstop up, mesh down)", () => {
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.12), layout, mode: "backlit", mesh, annotate: false });
    expect(r.nozzle).toBe("too_high");
    expect(r.action.correction).toBeCloseTo(r.bestOffset, 6);
    expect(r.action.positionEndstopDelta).toBeCloseTo(-r.bestOffset, 6);
    expect(r.action.positionEndstopDelta).toBeGreaterThan(0);
    const shifted = parseMeshText(r.mesh!);
    expect(shifted.points[3][5] - mesh.points[3][5]).toBeCloseTo(r.bestOffset, 5);
  });
  it("beyond the tested range -> out_of_range with a bound, both ways", () => {
    const lo = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.27), layout, mode: "backlit", annotate: false });
    expect(lo.status).toBe("out_of_range");
    expect(lo.direction).toBe("lower");
    expect(lo.action.atLeast).toBe(true);
    expect(lo.bestOffset).toBeCloseTo(-0.2, 6);
    const hi = analyzeCoarse({ image: renderCoarsePhoto(layout, 0.27, { mode: "on-bed" }), layout, mode: "on-bed", corners, annotate: false });
    expect(hi.status).toBe("out_of_range");
    expect(hi.direction).toBe("raise");
    expect(hi.nozzle).toBe("too_close");
  });
  it("nothing within 0.025 mm -> no global change", () => {
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, 0, { seed: 4 }), layout, mode: "backlit", annotate: false });
    expect(r.nozzle).toBe("ok");
    expect(r.action.correction).toBe(0);
  });
  it("texture that is not line-shaped (bed sparkle, noise) is refused, whatever its level", () => {
    for (const mode of ["backlit", "on-bed"] as const) {
      const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.1, { mode, lines: false, noiseAmp: 0.5 }), layout, mode, corners, annotate: false });
      expect(r.status).toBe("uncertain");
      expect(r.action.correction).toBe(0);
      expect(r.suggestion).toMatch(/anisotropy/);
    }
  });
  it("a low-resolution photo (lines not resolved) is refused", () => {
    const small = { width: 480, height: 400 };
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.1, { mode: "on-bed", ...small }), layout, mode: "on-bed", corners: synthCorners(layout, small.width, small.height), annotate: false });
    expect(r.status).toBe("uncertain");
    expect(r.suggestion).toMatch(/px per mm/);
  });
  it("a photo rotated by 180° is turned back by the fiducial", () => {
    const c = corners;
    const rotated = { frontLeft: c.backRight, frontRight: c.backLeft, backRight: c.frontLeft, backLeft: c.frontRight };
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, -0.08, { corners: rotated }), layout, mode: "backlit", annotate: false });
    expect(r.orientation.flipped).toBe("xy");
    expect(Math.abs(r.bestOffset + 0.08)).toBeLessThanOrEqual(0.03);
  });
  it("a photo rotated by 90° (no rotation given) is not read: the outline has the wrong aspect", () => {
    // 0.4 mm layer: 4x3 neighbours up to 0.3 apart can still be linked.
    const wide = generateCoarseLayout({ bedX: 245, bedY: 245, layerHeight: 0.4, offsets: [-0.2, -0.15, -0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3] });
    // Render the 4x3 block rotated: its front edge on the left of the image (taller than wide).
    const img = renderCoarsePhoto(wide, -0.08, { corners: { frontLeft: { x: 560, y: 1250 }, backLeft: { x: 1240, y: 1250 }, backRight: { x: 1240, y: 330 }, frontRight: { x: 560, y: 330 } } });
    const r = analyzeCoarse({ image: img, layout: wide, mode: "backlit", annotate: false });
    expect(r.status).toBe("uncertain");
    expect(r.action.correction).toBe(0);
    expect(r.suggestion).toMatch(/outline/);
  });
  // Too close: the lowest patches print nothing, or weld to the bed and tear when peeled. They are the
  // corner and fiducial patches, so automatic corners must never turn that into a confident wrong answer.
  for (const truth of [0.05, 0.1, 0.15]) {
    it(`too close by ${truth} with the lowest patches gone: auto corners never give a wrong sign, manual corners read it`, () => {
      for (const seed of [2, 5]) {
        const image = renderCoarsePhoto(layout, truth, { seed, closeMissingAt: 0.25 });
        const auto = analyzeCoarse({ image, layout, mode: "backlit", annotate: false });
        if (auto.status !== "uncertain") expect(Math.abs(auto.action.correction - truth)).toBeLessThanOrEqual(0.05);
        expect(auto.action.correction).toBeGreaterThanOrEqual(0);
        const manual = analyzeCoarse({ image, layout, mode: "backlit", corners, annotate: false });
        expect(manual.status).not.toBe("uncertain");
        expect(manual.nozzle).toBe("too_close");
        expect(Math.abs(manual.bestOffset - truth)).toBeLessThanOrEqual(0.03);
        expect(manual.patches.some((p) => p.ignored)).toBe(true);
        expect(manual.suggestion).toMatch(/too CLOSE/);
      }
    });
  }
  it("missing corner patches (rank 1-3) with auto corners: uncertain, not a wrong sign", () => {
    const r = analyzeCoarse({ image: renderCoarsePhoto(layout, 0.1, { seed: 2, dropRanks: [1, 2, 3] }), layout, mode: "backlit", annotate: false });
    expect(r.status).toBe("uncertain");
    expect(r.action.correction).toBe(0);
  });
  it("v1 loose pieces laid by hand (jitter) on a 4x3 layout still read right", () => {
    for (const truth of [-0.12, 0.05]) {
      const r = analyzeCoarse({ image: renderCoarsePhoto(layoutV1, truth, { jitterMm: 1, seed: 2 }), layout: layoutV1, mode: "backlit", annotate: false });
      expect(r.status).toBe("ok");
      expect(Math.abs(r.bestOffset - truth)).toBeLessThanOrEqual(0.03);
    }
  });
  it("small custom layout (5 offsets, loose patches): never a wrong sign", () => {
    // 0.1 mm steps in the corner-first cell order cannot be linked into one sheet: loose patches.
    const small: CoarseLayout = generateCoarseLayout({ bedX: 245, bedY: 245, offsets: [-0.2, -0.1, 0, 0.1, 0.2], links: false });
    let read = 0;
    for (const truth of [-0.12, -0.05, 0, 0.1]) {
      const m = analyzeCoarse({ image: renderCoarsePhoto(small, truth, { seed: 2 }), layout: small, mode: "backlit", corners: synthCorners(small), annotate: false });
      if (m.status !== "uncertain") {
        read++;
        expect(Math.abs(m.bestOffset - truth)).toBeLessThanOrEqual(0.06);
        if (Math.abs(truth) > 0.06) expect(Math.sign(m.action.correction)).toBe(Math.sign(truth));
      }
    }
    expect(read).toBeGreaterThanOrEqual(2);
  });
  it("too close with the lowest patches a smooth see-through film (no ridges): never 'too high'", () => {
    for (const mode of ["backlit", "on-bed"] as const)
      for (const truth of [0.1, 0.15])
        for (const filmAt of [0.12, 0.16])
          for (const filmMix of [0.3, 0.6]) {
            const r = analyzeCoarse({ image: renderCoarsePhoto(layout, truth, { mode, filmAt, filmMix, closeMissingAt: 0.3, seed: 2 }), layout, mode, corners: mode === "on-bed" ? corners : undefined, annotate: false });
            expect([mode, truth, filmAt, filmMix, r.nozzle === "too_high" || r.nozzle === "ok"]).toEqual([mode, truth, filmAt, filmMix, false]);
          }
  });
  it("on-bed photos need corners", () => {
    expect(() => analyzeCoarse({ image: renderCoarsePhoto(layout, 0, { mode: "on-bed", width: 300, height: 250 }), layout, mode: "on-bed" })).toThrow(/corners/);
  });
});

/** Orca-like single-layer G-code of the coarse test (comment labels), objects in `order`. */
function coarseGcode(order = layout.patches.map((p) => p.name), z = layout.params.layerHeight) {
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
  it("each patch at its offset, every travel between patches 0.4 mm above the highest offset, sum 0", () => {
    const r = prepareLadderGcode(coarseGcode(), layout);
    expect(r.failSafe).toBe(true);
    expect(r.hop).toBe(0.4);
    expect(r.lift).toBeCloseTo(0.6, 6);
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
        expect(cur).toBe(600);
      }
    }
    expect(travelsBetween).toBeGreaterThan(0);
    expect(cur).toBe(0);
  });
  for (const [name, fixture, lay, z] of [
    ["v1.4.0 layout (loose patches, first layer 0.4)", "coarse-orca-labels.gcode", layoutV1, 0.4],
    ["v2 layout (linked patches, first layer 0.3)", "coarse-v2-orca-labels.gcode", layout, 0.3],
  ] as const) {
    it(`real OrcaSlicer slice, ${name}, Vyper profile, Intra-layer order = As object list`, () => {
      const input = fixtureText(fixture);
      const r = prepareLadderGcode(input, lay);
      expect(r.printOrder).toEqual(lay.patches.map((p) => p.name));
      expect(r.firstLayerZ).toBeCloseTo(z, 6);
      expect(r.lift).toBeCloseTo(0.6, 6);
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
          if (cur === 600) lifts++;
          expect(cur).toBeLessThanOrEqual(600);
          continue;
        }
        const s = /^; printing object (\S+)/.exec(line);
        if (s) inside = Math.round(lay.patches.find((p) => p.name === s[1])!.offset * 1000);
        if (cls.classify(line) === "extrude") expect(cur).toBe(inside ?? 0); // every patch at its own offset (skirt at 0), never at the lift
      }
      expect(lifts).toBe(lay.patches.length); // lifted before every next patch, and before the end
      expect(cur).toBe(0);
    });
  }
  it("v2 real slice: every tab is printed inside its owner's label, i.e. after the lower patch it lands on", () => {
    // Sliced from the 12-tab draft (before LINK_MIN_STEP/LINK_MIN_CONTACT); the 9 tabs kept are checked.
    const g = fixtureText("coarse-v2-orca-labels.gcode");
    const samples: { obj: string | null; x: number; y: number }[] = [];
    let inside: string | null = null;
    let x = 0;
    let y = 0;
    for (const line of g.split("\n")) {
      const s = /^; printing object (\S+)/.exec(line);
      if (s) inside = s[1];
      if (/^; stop printing/.test(line)) inside = null;
      const mx = /X([-\d.]+)/.exec(line);
      const my = /Y([-\d.]+)/.exec(line);
      const [px, py] = [x, y];
      if (mx) x = Number(mx[1]);
      if (my) y = Number(my[1]);
      if (/^G1 .*E[\d.]/.test(line)) for (let t = 0; t <= 1; t += 0.1) samples.push({ obj: inside, x: px + (x - px) * t, y: py + (y - py) * t });
    }
    for (const l of layout.links) {
      const inTab = samples.filter((p) => p.x >= l.rect.x0 && p.x <= l.rect.x1 && p.y >= l.rect.y0 && p.y <= l.rect.y1);
      expect(inTab.filter((p) => p.obj === l.owner).length).toBeGreaterThan(20);
      // Only the owner extrudes in the gap part of the tab.
      const gapPart = inTab.filter((p) => !layout.patches.some((q) => p.x > q.rect.x0 - 0.3 && p.x < q.rect.x1 + 0.3 && p.y > q.rect.y0 - 0.3 && p.y < q.rect.y1 + 0.3));
      expect(gapPart.length).toBeGreaterThan(0);
      expect(gapPart.every((p) => p.obj === l.owner)).toBe(true);
    }
  });
  it("refuses patches printed out of order (Orca's default intra-layer order)", () => {
    const shuffled = layout.patches.map((p) => p.name);
    [shuffled[2], shuffled[7]] = [shuffled[7], shuffled[2]];
    expect(() => prepareLadderGcode(coarseGcode(shuffled), layout)).toThrow(/As object list/);
  });
  it("refuses a slice at the wrong first-layer height (the -0.20 patch would hit the bed)", () => {
    expect(() => prepareLadderGcode(coarseGcode(undefined, 0.2), layout)).toThrow(/First layer height|first layer/);
  });
});
