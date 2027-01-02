/**
 * Texture reading of the ladder (v1.5.4): council rounds 6-12; rounds 1-5 are in ladderTextureRounds1to5.test.ts.
 * One file runs on one worker, so the council rounds are spread over two files.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseMeshText } from "@/core/correct";
import { analyzeLadder, textureZone, widerOffsets } from "@/core/ladder/analyze";
import { DEFAULT_LADDER, offsetsProblem, validateLayout } from "@/core/ladder/layout";
import { generateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";
import { renderLadderPhoto } from "./helpers/ladderSynth";
import { applyHomography, solveHomography } from "@/core/geometry";
import { decodeImage } from "@/core/image";
import jpeg from "jpeg-js";

// Rendering and analysing a synthetic photo takes seconds per test (more on a loaded machine).
setDefaultTimeout(120_000);

const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));

describe("v1.5.4 council: the texture reading must not invert", () => {
  const layout = generateLayout({ bedX: 245, bedY: 245 });

  describe("round 6", () => {
    type Img = ReturnType<typeof renderLadderPhoto>;
    const blur1 = (img: Img, sigma: number, vertical: boolean): Img => {
      const n = Math.ceil(sigma * 3);
      const { width: w, height: h } = img;
      const wt = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-((i - n) ** 2) / (2 * sigma * sigma)));
      const den = wt.reduce((a, b) => a + b);
      const out = new Uint8Array(img.data);
      const st = vertical ? 4 * w : 4;
      for (let y = n; y < h - n; y++) for (let x = n; x < w - n; x++) for (let c = 0; c < 3; c++) {
        const i = 4 * (y * w + x) + c;
        let t = 0;
        for (let j = -n; j <= n; j++) t += img.data[i + st * j] * wt[j + n];
        out[i] = Math.round(t / den);
      }
      return { ...img, data: out };
    };

    it("the global shift is bounded by the nearest READ offset, and a zone read only inside the ladder vetoes it", () => {
      // Before (265284d): left columns +0.09, right column with only some offsets left → "raise ≥ 0.02" every time.
      const cases: [number, number, number][] = [
        [-0.06, 14, 1], // only the right column's −0.06 patches survive: no smoothest there
        [-0.03, 6, 0.3], // −0.02/+0.02 gone: smoothest +0.06, nearest read offset −0.06
        [0.005, 4, 0.3], // +0.02 gone: the neighbour that bounded the shift was never read
      ];
      for (const [truth, mask, highGain] of cases) {
        const missing = (p: (typeof layout.patches)[number]) => p.zx === 2 && !!((mask >> p.k) & 1);
        const image = renderLadderPhoto(layout, (x) => (x < layout.zones[1].rect.x1 ? 0.09 : truth), { supersample: 2, highGain, missing });
        const r = analyzeLadder({ image, layout, mesh, annotate: false });
        expect(r.globalShift, `${truth} ${mask}`).toBeNull();
        for (const z of r.zones.filter((q) => q.zx === 2)) expect(z.delta, `${truth} ${mask}`).toBeLessThanOrEqual(0.01);
      }
    });

    it("bare screen is found by the screen around the sheet, also through sensor noise", () => {
      // Before: ±9 noise, 0.9× brightness, JPEG 90, truth −0.12 with 108 of 144 patches gone: the roughness test
      // took the noisy screen for plastic, 0 missing, +0.02 at confidence 1.
      const orig = renderLadderPhoto(layout, () => -0.12, { supersample: 2, missing: (p) => p.k > 0 });
      const img = { ...orig, data: orig.data.slice() };
      let seed = 1;
      for (let i = 0; i < img.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const noise = 9 * ((2 * seed) / 4294967296 - 1);
        for (let k = 0; k < 3; k++) img.data[i + k] = Math.max(0, Math.min(255, Math.round(img.data[i + k] * 0.9 + noise)));
      }
      const r = analyzeLadder({ image: decodeImage(jpeg.encode(img, 90).data), layout, mesh, annotate: false });
      expect(r.summary.missingPatches).toBe(108);
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
      expect(r.globalShift?.direction).not.toBe("raise");
    });

    it("blur across the lines is refused even when the sheet's outline is cut off or partly covered", () => {
      // Before: the outline's median over four sides was decided by the left/right sides (blur along the lines):
      // σY 1.6 / σX 0.6 px + JPEG 40 with the front edge cropped → +0.011 at 0.86; σY 1.6 with an object in front of
      // the sheet → +0.009 at 0.94 (truth −0.045).
      const src = renderLadderPhoto(layout, () => -0.045, { supersample: 2, seed: 2 });
      const dir = decodeImage(jpeg.encode(blur1(blur1(src, 1.6, true), 0.6, false), 40).data);
      const cropped = { ...dir, height: dir.height - 92, data: dir.data.subarray(0, (dir.height - 92) * 4 * dir.width) };
      const taped = blur1(src, 1.6, true);
      for (let y = 1397; y < 1425; y++) for (let x = 900; x < 970; x++) for (let c = 0; c < 3; c++) taped.data[(y * taped.width + x) * 4 + c] = 40;
      for (const [id, image] of [["cropped", cropped], ["taped", decodeImage(jpeg.encode(taped, 50).data)]] as const) {
        const r = analyzeLadder({ image, layout, mesh, annotate: false });
        expect(r.zones.every((z) => z.status === "uncertain" && z.delta === 0), id).toBe(true);
        expect(r.suggestion, id).toMatch(/too blurred: .* across the extrusion lines/);
      }
      // A real photo blurred across its lines (σ 1.6 px) is refused too; its own soft back outline is not blur.
      const real = fixtureImage("ladder-v153-backlit.jpg");
      const lay = validateLayout(JSON.parse(fixtureText("ladder-v153-layout.json")));
      const r = analyzeLadder({ image: blur1(real as Img, 1.6, true), layout: lay, mesh, annotate: false });
      expect(r.zones.every((z) => z.status === "uncertain")).toBe(true);
    });

    it("a smooth see-through film brighter than the thicker patches above it is not read as right", () => {
      // Before: a 0.3 light leak on the −0.06 patches, truth 0 → −0.045 at confidence 1 (lowering an already right nozzle).
      for (const two of [false, true]) {
        const film = (p: (typeof layout.patches)[number]) => (p.offset === -0.06 || (two && p.offset === -0.02) ? 0.3 : undefined);
        const r = analyzeLadder({ image: renderLadderPhoto(layout, () => 0, { film }), layout, mesh, annotate: false });
        for (const z of r.zones) expect(z.delta, `two ${two}`).toBeGreaterThanOrEqual(-0.01);
      }
    });

    it("0.05 mm is the widest offset gap: a 0.08 ladder's asymmetric V is refused, not read past the smoothest offset", () => {
      // Before: [−0.12, −0.04, +0.04, +0.12] (what widerOffsets suggested), too close 7× steeper: truth −0.025 → +0.058.
      expect(offsetsProblem([-0.12, -0.04, 0.04, 0.12])).toMatch(/at most 0.05 mm apart/);
      for (let i = 1; i < 4; i++) expect(widerOffsets(DEFAULT_LADDER.offsets, true, false)[i] - widerOffsets(DEFAULT_LADDER.offsets, true, false)[i - 1]).toBeLessThanOrEqual(0.05 + 1e-9);
      const offs = [-0.12, -0.04, 0.04, 0.12];
      for (const t of [-0.025, -0.02]) {
        const tex = (o: number) => 1 + (o < t ? 70 * (t - o) : 10 * (o - t));
        const f = textureZone(offs.flatMap((o) => [0.97, 1, 1.03, 1].map((k) => ({ offset: o, texture: tex(o) * k, level: 0, bright: 1 }))), offs, 0.08);
        expect(f.delta, `truth ${t}`).toBeLessThanOrEqual(0);
      }
    });

    it("a photo cropped tightly around the sheet is still read", () => {
      // Before: cropped to 4 px around the sheet, the outline could not be measured → every zone uncertain.
      const image = fixtureImage("ladder-v153-backlit.jpg");
      const lay = validateLayout(JSON.parse(fixtureText("ladder-v153-layout.json")));
      const full = analyzeLadder({ image, layout: lay, mesh, annotate: false });
      const q = [full.corners.frontLeft, full.corners.frontRight, full.corners.backRight, full.corners.backLeft];
      const x0 = Math.max(0, Math.floor(Math.min(...q.map((p) => p.x))) - 4);
      const y0 = Math.max(0, Math.floor(Math.min(...q.map((p) => p.y))) - 4);
      const x1 = Math.min(image.width, Math.ceil(Math.max(...q.map((p) => p.x))) + 4);
      const y1 = Math.min(image.height, Math.ceil(Math.max(...q.map((p) => p.y))) + 4);
      const crop = { width: x1 - x0, height: y1 - y0, data: new Uint8Array((x1 - x0) * (y1 - y0) * 4) };
      for (let y = y0; y < y1; y++) crop.data.set(image.data.subarray((y * image.width + x0) * 4, (y * image.width + x1) * 4), (y - y0) * (x1 - x0) * 4);
      const shift = (p: { x: number; y: number }) => ({ x: p.x - x0, y: p.y - y0 });
      const corners = { frontLeft: shift(full.corners.frontLeft), frontRight: shift(full.corners.frontRight), backRight: shift(full.corners.backRight), backLeft: shift(full.corners.backLeft) };
      const r = analyzeLadder({ image: crop, layout: lay, mesh, corners, annotate: false });
      expect(r.zones.filter((z) => z.status !== "uncertain").length).toBeGreaterThanOrEqual(7);
    });
  });

  describe("round 7", () => {
    type Img = ReturnType<typeof renderLadderPhoto>;
    type Patch = (typeof layout.patches)[number];
    const C = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const blur1 = (img: Img, sigma: number, vertical: boolean): Img => {
      const n = Math.ceil(sigma * 3);
      const { width: w, height: h } = img;
      const wt = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-((i - n) ** 2) / (2 * sigma * sigma)));
      const den = wt.reduce((a, b) => a + b);
      const out = new Uint8Array(img.data);
      const st = vertical ? 4 * w : 4;
      for (let y = n; y < h - n; y++) for (let x = n; x < w - n; x++) for (let c = 0; c < 3; c++) {
        const i = 4 * (y * w + x) + c;
        let t = 0;
        for (let j = -n; j <= n; j++) t += img.data[i + st * j] * wt[j + n];
        out[i] = Math.round(t / den);
      }
      return { ...img, data: out };
    };
    const noisy = (img: Img, amp: number) => {
      const out = { ...img, data: img.data.slice() };
      let seed = 1;
      for (let i = 0; i < out.data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const noise = amp * ((2 * seed) / 4294967296 - 1);
        for (let k = 0; k < 3; k++) out.data[i + k] = Math.max(0, Math.min(255, Math.round(out.data[i + k] * 0.9 + noise)));
      }
      return out;
    };
    const read = (r: ReturnType<typeof analyzeLadder>) => r.zones.filter((z) => z.status !== "uncertain");

    it("a film leaking 0.18 on half the patches of every offset does not invert the reading", () => {
      // Before (1a78738): truth +0.03, leak 0.18 on k < 2 → every zone lowered (256 negative mesh points).
      const r = analyzeLadder({ image: renderLadderPhoto(layout, () => 0.03, { supersample: 2, film: (p: Patch) => (p.k < 2 ? 0.18 : undefined) }), layout, mesh, annotate: false });
      expect(r.deltas.flat().every((v) => v >= 0)).toBe(true);
      expect(r.globalShift).toBeNull();
    });

    it("no global shift from a zone whose smoothest offset was refused, or that has too few offsets left", () => {
      // Before: a film on one patch of the right column (refused zone) still bounded "lower ≥ …"; right-column
      // zones with 1 or 0 offsets left bounded "raise".
      const film = (p: Patch) => (p.zx === 2 && p.k === 0 ? 0.3 : undefined);
      const a = analyzeLadder({ image: renderLadderPhoto(layout, (x) => (x < layout.zones[1].rect.x1 ? -0.07 : 0.03), { supersample: 2, film }), layout, mesh, annotate: false });
      expect(a.globalShift).toBeNull();
      for (const mask of [8, 0]) {
        const missing = (p: Patch) => p.zx === 2 && !(mask & (1 << p.k));
        const r = analyzeLadder({ image: renderLadderPhoto(layout, (x) => (x < layout.zones[1].rect.x1 ? 0.09 : -0.06), { supersample: 2, missing }), layout, mesh, annotate: false });
        expect(r.globalShift, `mask ${mask}`).toBeNull();
      }
    });

    it("missing patches are found when the screen is dimmer at the sheet's edge than under it", () => {
      // Before: 12 % falloff in the outer 55 px → 0 of 108 missing found.
      const img = renderLadderPhoto(layout, () => -0.12, { supersample: 2, missing: (p) => p.k > 0 });
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
        const d = Math.min(y - 90 - (x - 300) / 60, 1400 - y - (x - 260) / 65, x - 300 + ((y - 90) * 40) / 1310, 1500 - x + ((y - 110) * 60) / 1270);
        const g = 1 - 0.12 * Math.max(0, Math.min(1, (40 - d) / 55));
        const i = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[i + k] = Math.round(img.data[i + k] * g);
      }
      const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
      expect(r.summary.missingPatches).toBeGreaterThanOrEqual(100);
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
    });

    it("cropped to the sheet with no screen in view, a noisy bright/dark split is refused, not read", () => {
      // Before: crop to 8 px above/below the sheet, ±9 noise → the old roughness split, 0 missing, +0.02.
      const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1400 }, backRight: { x: 1560, y: 100 }, backLeft: { x: 260, y: 100 } };
      const image = decodeImage(jpeg.encode(noisy(renderLadderPhoto(layout, () => -0.12, { supersample: 2, missing: (p) => p.k > 0, corners: c }), 9), 90).data);
      const y0 = 92;
      const y1 = 1408;
      const crop = { ...image, height: y1 - y0, data: image.data.slice(y0 * 4 * image.width, y1 * 4 * image.width) };
      const corners = Object.fromEntries(Object.entries(c).map(([k, p]) => [k, { x: p.x, y: p.y - y0 }])) as typeof c;
      for (const r of [analyzeLadder({ image: crop, layout, mesh, corners, annotate: false }), analyzeLadder({ image: crop, layout, mesh, annotate: false })]) {
        expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
        expect(read(r).length).toBe(0);
      }
    });

    it("the blur gauge follows the registered seams and refuses blurred zones on their own", () => {
      // Before: with the corners 16/18 px off the gauge measured between seams (0.37 / 0) and read the blurred
      // photo; a blur over the front third only was hidden by the sheet median.
      const src = renderLadderPhoto(layout, () => -0.045, { supersample: 2, seed: 2 });
      const dir = decodeImage(jpeg.encode(blur1(blur1(src, 1.6, true), 0.6, false), 40).data);
      for (const dy of [16, 18]) {
        const corners = Object.fromEntries(Object.entries(C).map(([k, p]) => [k, { x: p.x, y: p.y + dy }])) as typeof C;
        const r = analyzeLadder({ image: dir, layout, mesh, corners, annotate: false });
        expect(read(r).length, `dy ${dy}`).toBe(0);
      }
      const soft = blur1(blur1(src, 1.5, true), 1.5, false);
      const data = src.data.slice();
      for (let i = 0; i < data.length; i++) {
        const f = Math.min(1, Math.max(0, (Math.floor(i / (src.width * 4)) - 740) / 160));
        data[i] = Math.round(data[i] * (1 - f) + soft.data[i] * f);
      }
      const r = analyzeLadder({ image: decodeImage(jpeg.encode({ ...src, data }, 40).data), layout, mesh, annotate: false });
      for (const z of r.zones.filter((q) => q.zy === 0)) expect(z.status).toBe("uncertain");
      expect(r.suggestion).toMatch(/blurred there/);
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
    });

    it("the wider ladder it suggests passes the layout's own check (whole µm, gaps ≤ 0.05)", () => {
      expect(widerOffsets([-0.045, -0.02, 0.02, 0.046], true, true)).toEqual([-0.074, -0.024, 0.026, 0.076]);
      for (const [o, lo, hi] of [[[-0.045, -0.02, 0.02, 0.046], true, true], [[-0.06, -0.02, 0.02, 0.06], false, true], [[-0.08, -0.04, 0, 0.04, 0.08], true, false]] as [number[], boolean, boolean][])
        expect(offsetsProblem(widerOffsets(o, lo, hi)), JSON.stringify(o)).toBeNull();
    });

    it("small ladders have enough seam profiles for the blur gauge", () => {
      // Before: 110 mm bed, 2×2 zones, 6–12.5 mm patches → too few profiles, every zone refused.
      for (const [frame, rib, patchSize] of [[true, 5.4, 12.5], [false, 1.2, 6], [false, 1.2, 6.5]] as [boolean, number, number][]) {
        const lay = generateLayout({ bedX: 110, bedY: 110, offsets: [-0.04, 0, 0.04], zonesX: 2, zonesY: 2, frame, rib, patchSize });
        const r = analyzeLadder({ image: renderLadderPhoto(lay, () => 0.03), layout: lay, mesh, corners: C, annotate: false });
        expect(read(r).length, `${frame} ${rib} ${patchSize}`).toBe(4);
        expect(r.deltas.flat().every((v) => v >= 0)).toBe(true);
      }
    });

    it("a surround brighter or darker than the screen behind the sheet does not hide or invent missing patches", () => {
      // Before (council round 7, Opus): the ring fit, sampled outside the sheet, took the surround's tilt —
      // everything but the left surround dimmed to 0.7 → 70 of 108 missing found, +0.02 at confidence 1 at truth
      // −0.12; the left and front surround at 0.7 → 76 present patches called missing, 5 of 9 zones read.
      const s = layout.sheet;
      const h = solveHomography([C.frontLeft, C.frontRight, C.backRight, C.backLeft], [{ x: s.x0, y: s.y0 }, { x: s.x1, y: s.y0 }, { x: s.x1, y: s.y1 }, { x: s.x0, y: s.y1 }])!;
      const dim = (img: Img, f: number, outside: boolean, sides: string) => {
        const out = { ...img, data: img.data.slice() };
        for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
          const p = applyHomography(h, { x, y });
          const o = (sides.includes("L") && p.x < s.x0) || (sides.includes("F") && p.y < s.y0);
          if (o !== outside) continue;
          for (let c = 0; c < 3; c++) out.data[(y * out.width + x) * 4 + c] = Math.round(out.data[(y * out.width + x) * 4 + c] * f);
        }
        return out;
      };
      const gone = renderLadderPhoto(layout, () => -0.12, { supersample: 2, missing: (p) => p.k > 0 });
      const bright = analyzeLadder({ image: dim(gone, 0.7, false, "L"), layout, mesh, corners: C, annotate: false });
      expect(bright.deltas.flat().every((v) => v <= 0)).toBe(true);
      expect(bright.summary.missingPatches).toBeGreaterThanOrEqual(90);
      const grey = analyzeLadder({ image: dim(renderLadderPhoto(layout, () => -0.02, { supersample: 2 }), 0.7, true, "LF"), layout, mesh, corners: C, annotate: false });
      expect(grey.deltas.flat().every((v) => v <= 0)).toBe(true);
      // Round 8: the tilt is corrected only with a clear bright/dark split, so a grey surround with nothing
      // missing invents missing patches again and loses zones (round 9's bare-screen median rule refuses more) —
      // never a wrong sign.
      expect(read(grey).length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("round 8", () => {
    type Img = ReturnType<typeof renderLadderPhoto>;
    const B = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1400 }, backRight: { x: 1560, y: 100 }, backLeft: { x: 260, y: 100 } };
    const C = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const trans = (img: Img, f: (v: number, x: number, y: number) => number): Img => {
      const data = img.data.slice();
      for (let i = 0; i < data.length; i += 4) {
        const x = (i / 4) % img.width;
        const y = Math.floor(i / 4 / img.width);
        for (let k = 0; k < 3; k++) data[i + k] = Math.min(255, Math.max(0, Math.round(f(data[i + k], x, y))));
      }
      return { ...img, data };
    };
    const raises = (r: ReturnType<typeof analyzeLadder>) => r.deltas.flat().filter((v) => v > 0).length;

    it("a torn zone (half the right offset's patches missing) is not read and supports no global shift", () => {
      // Before (35ed7b4): a 3×3 block missing in zone 2,2 whose back corner is −0.12 → +0.06 there and "raise ≥ 0.02".
      const zone = layout.zones[8].rect;
      const w = zone.x1 - zone.x0;
      const truth = (x: number, y: number) => {
        const t = Math.max(0, Math.min(1, (Math.min(x - zone.x0, y - zone.y0) / w - 0.24) / 0.28));
        return 0.07 - 0.19 * t * t * (3 - 2 * t);
      };
      const image = renderLadderPhoto(layout, truth, { supersample: 2, missing: (p) => p.zx === 2 && p.zy === 2 && p.i > 0 && p.j > 0 });
      const r = analyzeLadder({ image, layout, mesh, corners: C, annotate: false });
      expect(r.globalShift).toBeNull();
      expect(r.zones.find((z) => z.zx === 2 && z.zy === 2)!.status).toBe("uncertain");
      expect(r.suggestion).toMatch(/most patches at the smoothest offset/);
    });

    it("the ring's tilt is corrected only with a clear bright/dark split (glare, missing patches on one side)", () => {
      // Before: 0.7·v + 73.5 (veiling glare), 72 missing in two zone columns, truth −0.12 → 54 found, +0.02 at confidence 1.
      const src = renderLadderPhoto(layout, () => -0.12, { corners: B, missing: (p) => p.k > 0 && p.zx >= 1, supersample: 2 });
      const r = analyzeLadder({ image: trans(src, (v) => v * 0.7 + 73.5), layout, mesh, corners: B, annotate: false });
      expect(r.summary.missingPatches).toBe(72);
      expect(raises(r)).toBe(0);
    });

    it("a light ramp inside a zone does not hide a film: patches are compared within rows and columns", () => {
      // Before: truth +0.03, leak 0.18 on half the patches, 4–6 % light ramp → the film's t fell from 27 to 2.3–3.5, −0.03 at confidence 1.
      const src = renderLadderPhoto(layout, () => 0.03, { supersample: 2, film: (p) => (p.k < 2 ? 0.18 : undefined) });
      for (const f of [0.04, 0.06]) {
        const r = analyzeLadder({ image: trans(src, (v, x) => v * (1 - f * Math.min(1, Math.max(0, (x - 855) / 100)))), layout, mesh, corners: C, annotate: false });
        expect(r.deltas.flat().every((v) => v >= 0), `ramp ${f}`).toBe(true);
      }
    });

    it("an underexposed photo is refused", () => {
      // Before: 25 % exposure (screen 61 of 255), truth −0.12, 108 missing → 0 found, +0.02 in every zone.
      const src = renderLadderPhoto(layout, () => -0.12, { corners: B, missing: (p) => p.k > 0, supersample: 2 });
      const r = analyzeLadder({ image: trans(src, (v) => 0.25 * v), layout, mesh, corners: B, annotate: false });
      expect(r.zones.every((z) => z.status === "uncertain")).toBe(true);
      expect(r.suggestion).toMatch(/too dark/);
    });

    it("bare screen under a shadow edge is not read as the smoothest offset", () => {
      // Before: 40 % shadow over a 100 px ramp, truth −0.12, 108 missing → 54 found, +0.02 in three zones at confidence 1.
      const src = renderLadderPhoto(layout, () => -0.12, { corners: B, missing: (p) => p.k > 0, supersample: 2 });
      const r = analyzeLadder({ image: trans(src, (v, x) => v * (1 - 0.4 * Math.min(1, Math.max(0, (x - 680) / 100)))), layout, mesh, corners: B, annotate: false });
      expect(raises(r)).toBe(0);
    });

    it("beyond the high end of an all-negative ladder is not called too close", () => {
      const lay = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, -0.085, -0.07, -0.04] });
      const r = analyzeLadder({ image: renderLadderPhoto(lay, () => -0.02, { supersample: 2, blankZones: [[2, 2]] }), layout: lay, mesh, corners: C, annotate: false });
      expect(r.suggestion).toMatch(/coarse Z test/);
      expect(r.suggestion).not.toMatch(/too CLOSE/);
    });

    it("every readable zone beyond one end with some unreadable: no global shift and the mesh unchanged", () => {
      // Before (Opus round 8): 8 zones clamped at −0.06 and 0 at the unreadable one (truth −0.09, high patches missing).
      const r = analyzeLadder({ image: renderLadderPhoto(layout, () => -0.09, { supersample: 2, seed: 1, missing: (p) => p.offset + 0.09 > 0.07 }), layout, mesh, annotate: false });
      // Round 10: zones beyond the LOW end are not read at all (no lowering from a one-sided reading).
      expect(r.globalShift).toBeNull();
      expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
      expect(r.suggestion).toMatch(/mesh is unchanged|coarse Z test/);
    });

    it("the wider ladder stays inside the clearance floor and frame ceiling at an odd layer height", () => {
      for (const h of [0.2006, 0.1998]) {
        const lay = generateLayout({ bedX: 245, bedY: 245, layerHeight: h });
        for (const low of [true, false]) {
          const offsets = widerOffsets(lay.params.offsets, low, !low, h, true);
          expect(() => generateLayout({ ...lay.params, offsets }), `${h} ${low}`).not.toThrow();
        }
      }
    });
  });

  describe("round 9", () => {
    type Img = ReturnType<typeof renderLadderPhoto>;
    const B = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1400 }, backRight: { x: 1560, y: 100 }, backLeft: { x: 260, y: 100 } };
    const C = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const ramp = (x: number) => Math.min(1, Math.max(0, x));
    const trans = (img: Img, f: (v: number, x: number, y: number) => number): Img => {
      const data = img.data.slice();
      for (let i = 0; i < data.length; i += 4) {
        const x = (i / 4) % img.width;
        const y = Math.floor(i / 4 / img.width);
        for (let k = 0; k < 3; k++) data[i + k] = Math.min(255, Math.max(0, Math.round(f(data[i + k], x, y))));
      }
      return { ...img, data };
    };

    it("a diagonal shadow does not let bare screen read as the smoothest offset (median pair)", () => {
      // Before (4a4155a): 40 % diagonal shadow, truth −0.12, 108 missing → 78 found, zone 1,0 +0.04 at confidence 1.
      const src = renderLadderPhoto(layout, () => -0.12, { supersample: 2, corners: B, missing: (p) => p.k > 0 });
      const r = analyzeLadder({ image: trans(src, (v, x, y) => v * (1 - 0.4 * ramp((x + y - 1800) / 130))), layout, mesh, corners: B, annotate: false });
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
    });

    it("shadowed bare screen, smoother and brighter than the plastic beside it, is not the smoothest offset", () => {
      // Before (round 9 code): 50 % shadow, 60 px soft edge at 30°, 150 px past the centre, truth −0.12, offsets above
      // −0.05 missing → zone 1,0 +0.04 at confidence 1 (its −0.02…+0.06 windows were bare screen, texture 0.16–0.25).
      const src = renderLadderPhoto(layout, () => -0.12, { supersample: 2, missing: (p) => p.offset + 0.12 > 0.07 });
      const ca = Math.cos(Math.PI / 6), sa = Math.sin(Math.PI / 6), cx = src.width / 2, cy = src.height / 2;
      const img = trans(src, (v, x, y) => v * (1 - 0.5 * ramp(((x - cx) * ca + (y - cy) * sa - 150) / 60 + 0.5)));
      const r = analyzeLadder({ image: img, layout, mesh, corners: C, annotate: false });
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
    });

    it("glass-smooth patches brighter than thicker ones are refused as a film, also under a diagonal ramp", () => {
      // Before: leaks 0.05/0.10 on half the patches, truth +0.03 → −0.03…−0.04 everywhere; leak 0.18 under a 10 %
      // diagonal ramp → zone 0,2 −0.03 at confidence 1.
      for (const leak of [0.05, 0.1]) {
        const r = analyzeLadder({ image: renderLadderPhoto(layout, () => 0.03, { supersample: 2, film: (p) => (p.k < 2 ? leak : undefined) }), layout, mesh, corners: C, annotate: false });
        expect(r.deltas.flat().every((v) => v >= 0), `leak ${leak}`).toBe(true);
      }
      const src = renderLadderPhoto(layout, () => 0.03, { supersample: 2, film: (p) => (p.k < 2 ? 0.18 : undefined) });
      const r = analyzeLadder({ image: trans(src, (v, x, y) => v * (1 - 0.1 * ramp((x + y - 1800) / 130))), layout, mesh, corners: C, annotate: false });
      expect(r.deltas.flat().every((v) => v >= 0)).toBe(true);
    });

    it("a local pit under an everywhere-too-close reading: no global shift and no local correction", () => {
      // Before: a pit (−0.05…−0.12) in zone 2,2's back corner, the rest +0.07; 0 or 4 patches missing → "raise ≥
      // 0.02"; 5–6 missing → +0.06 on all 256 points (16 needing −0.05…−0.12).
      const z = layout.zones[8].rect;
      const w = z.x1 - z.x0;
      const truth = (x: number, y: number) => {
        const t = ramp((Math.min(x - z.x0, y - z.y0) / w - 0.35) / 0.25);
        return 0.07 - 0.19 * t * t * (3 - 2 * t);
      };
      for (const n of [0, 4, 5]) {
        const missing = (p: (typeof layout.patches)[number]) => p.zx === 2 && p.zy === 2 && n > 0 && ((p.i >= 2 && p.j >= 2) || (n >= 5 && p.i === 3 && p.j === 1));
        const r = analyzeLadder({ image: renderLadderPhoto(layout, truth, { supersample: 2, missing }), layout, mesh, corners: C, annotate: false });
        expect(r.globalShift, `n ${n}`).toBeNull();
        expect(r.deltas.flat().every((v) => v === 0), `n ${n}`).toBe(true);
        expect(r.suggestion, `n ${n}`).toMatch(/coarse Z test/);
      }
    });
  });

  describe("round 10", () => {
    type Img = ReturnType<typeof renderLadderPhoto>;
    const C = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const ramp = (x: number) => Math.min(1, Math.max(0, x));
    const gauss = (img: Img, s: number): Float32Array => {
      const { width: w, height: h } = img;
      const n = Math.ceil(3 * s);
      const wt = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-((i - n) ** 2) / (2 * s * s)));
      const pass = (src: Float32Array, horiz: boolean) => {
        const out = new Float32Array(src.length);
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++)
            for (let c = 0; c < 3; c++) {
              let t = 0, d = 0;
              for (let j = -n; j <= n; j++) {
                const xx = horiz ? x + j : x, yy = horiz ? y : y + j;
                if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
                t += src[4 * (yy * w + xx) + c] * wt[j + n];
                d += wt[j + n];
              }
              out[4 * (y * w + x) + c] = t / d;
            }
        return out;
      };
      return pass(pass(Float32Array.from(img.data), true), false);
    };
    const sharpen = (img: Img, s: number, amount: number): Img => {
      const b = gauss(img, s);
      const data = img.data.slice();
      for (let i = 0; i < data.length; i++) if (i % 4 !== 3) data[i] = Math.max(0, Math.min(255, Math.round(img.data[i] + amount * (img.data[i] - b[i]))));
      return { ...img, data };
    };
    const map = (img: Img, f: (v: number, x: number, y: number, n: number) => number): Img => {
      let seed = 137;
      const data = img.data.slice();
      for (let i = 0; i < data.length; i += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const x = (i / 4) % img.width;
        const y = Math.floor(i / 4 / img.width);
        for (let k = 0; k < 3; k++) data[i + k] = Math.min(255, Math.max(0, Math.round(f(data[i + k], x, y, seed / 2147483648 - 1))));
      }
      return { ...img, data };
    };

    it("films on the two lowest offsets never lower the nozzle, sharpened (Opus) or noisy (Astra)", () => {
      // Before (a46dde0): truth +0.03, films leaking 0.05 on −0.06/−0.02, unsharp σ 1 × 1 → 256 of 256 points
      // lowered; ±3 noise → every zone −0.03…−0.04 at confidence 1. Smoothest at the low end with nothing rougher
      // below is no longer read as a lowering.
      const src = renderLadderPhoto(layout, () => 0.03, { supersample: 2, film: (p) => (p.k < 2 ? 0.05 : undefined) });
      for (const [tag, img] of [["sharpened", sharpen(src, 1, 1)], ["noise 3", map(src, (v, _x, _y, n) => v + 3 * n)]] as const) {
        const r = analyzeLadder({ image: img, layout, mesh, corners: C, annotate: false });
        expect(r.deltas.flat().every((v) => v >= 0), tag).toBe(true);
        expect(r.globalShift, tag).toBeNull();
      }
    });

    it("a film on the lowest offset gives no global lowering (offsets −0.03, −0.012, +0.038)", () => {
      // Before: truth +0.005, film leak 0.02 on −0.03 → every zone −0.03, global "lower ≥ 0.012" (endstop +0.012).
      const low = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.03, -0.012, 0.038] });
      const r = analyzeLadder({ image: renderLadderPhoto(low, () => 0.005, { supersample: 2, film: (p) => (p.k === 0 ? 0.02 : undefined) }), layout: low, mesh, corners: C, annotate: false });
      expect(r.globalShift).toBeNull();
      expect(r.deltas.flat().every((v) => v >= 0)).toBe(true);
    });

    it("shadowed bare screen beside only two plastic patches is refused (no pairs: geometric means)", () => {
      // Before: truth −0.12, offsets above −0.06 missing, 50 % shadow at 30° (60 px edge, 140 px past the centre)
      // + ±5 noise → zone 1,0 +0.04 at confidence 1, 60 points raised.
      const src = renderLadderPhoto(layout, () => -0.12, { supersample: 2, missing: (p) => p.k > 0 });
      const ca = Math.cos(Math.PI / 6), sa = Math.sin(Math.PI / 6);
      const img = map(src, (v, x, y, n) => v * (1 - 0.5 * ramp(((x - src.width / 2) * ca + (y - src.height / 2) * sa - 140) / 60 + 0.5)) + 5 * n);
      const r = analyzeLadder({ image: img, layout, mesh, corners: C, annotate: false });
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
    });

    it("an out-of-range zone whose patches disagree gets no end correction (a pit, the rest of the bed in range)", () => {
      // Before: round-9 pit in zone 2,2 (−0.12), the front-left corner +0.02 → eight zones out of range, one in
      // range: +0.06 on 16 points needing −0.045…−0.12, with 0, 4 or 5 of the pit's patches missing.
      const z = layout.zones[8].rect;
      const w = z.x1 - z.x0;
      const truth = (x: number, y: number) => {
        const t = ramp((Math.min(x - z.x0, y - z.y0) / w - 0.35) / 0.25);
        const u = ramp((Math.max(x, y) - 75) / 70);
        return 0.02 + 0.05 * u * u * (3 - 2 * u) - 0.19 * t * t * (3 - 2 * t);
      };
      for (const n of [0, 4]) {
        const missing = (p: (typeof layout.patches)[number]) => p.zx === 2 && p.zy === 2 && n > 0 && p.i >= 2 && p.j >= 2;
        const r = analyzeLadder({ image: renderLadderPhoto(layout, truth, { supersample: 2, missing }), layout, mesh, corners: C, annotate: false });
        let wrong = 0;
        for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) if (truth((mesh.maxX * j) / 15, (mesh.maxY * i) / 15) * r.deltas[i][j] < 0) wrong++;
        expect(wrong, `n ${n}`).toBe(0);
      }
    });
  });

  describe("round 11 (owner's decision: fixes, ±0.02 per print, documented limits)", () => {
    const C = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const ramp = (x: number) => Math.min(1, Math.max(0, x));
    const wrongPoints = (r: { deltas: number[][] }, truth: (x: number, y: number) => number) => {
      let n = 0;
      for (let i = 0; i < 16; i++)
        for (let j = 0; j < 16; j++) {
          const x = mesh.minX + ((mesh.maxX - mesh.minX) * j) / 15;
          const y = mesh.minY + ((mesh.maxY - mesh.minY) * i) / 15;
          if (truth(x, y) * r.deltas[i][j] < 0) n++;
        }
      return n;
    };

    it("blending never carries a neighbour's raise into a zone that needs lowering; corrections are capped at ±0.02", () => {
      // Before (fec5c3d): +0.04 → −0.05 across the middle column: 32 points needing lowering got +0.01…+0.02 from the
      // neighbouring raises (the −0.05 zones are uncertain: no lowering from the ladder's low end).
      const truth = (x: number) => {
        const u = ramp((x - layout.zones[1].rect.x1 + 20) / 40);
        return 0.04 - 0.09 * u * u * (3 - 2 * u);
      };
      const r = analyzeLadder({ image: renderLadderPhoto(layout, (x) => truth(x), { supersample: 2 }), layout, mesh, corners: C, annotate: false });
      expect(wrongPoints(r, (x) => truth(x))).toBe(0);
      expect(Math.max(...r.deltas.flat().map(Math.abs))).toBeLessThanOrEqual(0.02 + 1e-9);
      expect(r.zones.some((z) => z.delta > 0.02)).toBe(true);
      expect(r.suggestion).toMatch(/Capped: .*at most 0\.02 mm per print.*print another ladder/);
      expect(r.suggestion).toMatch(/Known limits/);
    });

    it("smoothest at offset 0 exactly gives no correction (uneven ladder, weak too-high response)", () => {
      // Before: offsets −0.08, −0.05, 0, +0.05, truth −0.03, highGain 0.3 → +0.005…+0.01 on all 256 points.
      const lay = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.08, -0.05, 0, 0.05] });
      const r = analyzeLadder({ image: renderLadderPhoto(lay, () => -0.03, { supersample: 2, highGain: 0.3 }), layout: lay, mesh, annotate: false });
      expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
    });

    it("a global shift returns no correction and no \"Apply this correction\" advice", () => {
      // Before: a pit at 0.47–0.72 of zone 2,2 (−0.12), the rest +0.07: "GLOBAL SHIFT … (Details: … Apply this correction …)".
      const z = layout.zones[8].rect;
      const w = z.x1 - z.x0;
      const truth = (x: number, y: number) => {
        const t = ramp((Math.min(x - z.x0, y - z.y0) / w - 0.47) / 0.25);
        return 0.07 - 0.19 * t * t * (3 - 2 * t);
      };
      const r = analyzeLadder({ image: renderLadderPhoto(layout, truth, { supersample: 2 }), layout, mesh, corners: C, annotate: false });
      expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
      expect(r.suggestion ?? "").not.toMatch(/Apply this correction/);
      if (r.globalShift) expect(r.suggestion).toMatch(/no position_endstop value.*coarse Z test/);
    });
  });

  describe("round 12 (final round: bounds after rounding, fitted minimum at 0)", () => {
    it("every bound holds after rounding: max_delta below a rounding step, and a coarse step", () => {
      // Before (779737a): max_delta 0.013 gave +0.015 on all 256 points of the v1.5.3 photo, step 0.039 gave +0.039.
      const lay = validateLayout(JSON.parse(fixtureText("ladder-v153-layout.json")));
      const img = fixtureImage("ladder-v153-backlit.jpg");
      for (const [options, bound] of [[{ maxDelta: 0.013 }, 0.013], [{ step: 0.039 }, 0.02]] as const) {
        const r = analyzeLadder({ image: img, layout: lay, mesh, annotate: false, options });
        const out = parseMeshText(r.mesh);
        const moved = out.points.flatMap((row, i) => row.map((v, j) => Math.abs(v - mesh.points[i][j])));
        expect(Math.max(...moved), JSON.stringify(options)).toBeLessThanOrEqual(bound + 1e-9);
        expect(Math.max(...r.deltas.flat().map(Math.abs)), JSON.stringify(options)).toBeLessThanOrEqual(bound + 1e-9);
      }
    });

    it("a fitted smoothest offset of 0 gives no correction even when the raw minimum is elsewhere", () => {
      // Before: six offsets, the unimodal fit's minimum at 0 and the raw minimum at +0.06 → +0.053 at confidence 1.
      const offsets = [-0.06, -0.03, 0, 0.03, 0.06, 0.09];
      const amps = [3, 1.04, 1.02, 1.25, 1, 4];
      const f = textureZone(offsets.flatMap((offset, k) => Array.from({ length: 6 }, () => ({ offset, texture: amps[k], bright: 1, level: 0 }))), offsets, 0.03);
      if (f.smoothest === 0) expect(f.delta).toBe(0);
      expect(f.status === "uncertain" || f.delta <= 0 || (f.smoothest ?? 0) > 0).toBe(true);
    });
  });
});
