import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { applyHomography, solveHomography, type SheetCorners } from "@/core/geometry";
import type { RgbaImage } from "@/core/image";
import { validateCoarseLayout } from "@/core/ladder/coarse";
import { analyzeCoarse } from "@/core/ladder/coarseAnalyze";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(120_000);

/** The v1.4.0 layout of the first real print (loose patches, 0.4 mm layer, -0.30..+0.20). */
const layoutV1 = validateCoarseLayout(fixtureText("coarse1-layout.json"));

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
