/**
 * Texture reading of the ladder (v1.5.4): council rounds 1-5; rounds 6-12 are in ladderTextureRounds6to12.test.ts.
 * One file runs on one worker, so the council rounds are spread over two files.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseMeshText } from "@/core/correct";
import { analyzeLadder, detectGlobalShift, LADDER_ANALYSIS_SIZE, seamBlurMm, textureZone, widerOffsets, type TextureSample, type ZoneStatus } from "@/core/ladder/analyze";
import { DEFAULT_LADDER, defaultZones, offsetsProblem, validateLayout } from "@/core/ladder/layout";
import { generateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";
import { renderLadderPhoto } from "./helpers/ladderSynth";
import { rectify } from "@/core/rectify";
import { decodeImage } from "@/core/image";
import jpeg from "jpeg-js";

// Rendering and analysing a synthetic photo takes seconds per test (more on a loaded machine).
setDefaultTimeout(120_000);

const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));

describe("v1.5.4 council: the texture reading must not invert", () => {
  const layout = generateLayout({ bedX: 245, bedY: 245 });
  const step = 0.04;
  const OFF = layout.params.offsets;
  const samples = (tex: number[], extra: (i: number) => Partial<TextureSample> = () => ({})): TextureSample[] =>
    OFF.flatMap((offset, i) => [0.97, 1, 1.03, 1].map((k) => ({ offset, texture: tex[i] * k, level: 0, bright: 1, ...extra(i) })));

  it("both ends smooth, the middle rough: not one valley, uncertain", () => {
    expect(textureZone(samples([1, 4, 4, 1]), OFF, step)).toMatchObject({ status: "uncertain", confidence: 0 });
  });

  it("a see-through band offset refuses, not only the band's first offset", () => {
    // Smoothest at +0.02 (level 0.4: see-through), −0.02 about as smooth: the band is −0.02…+0.02 (round 10: a
    // band reaching the low end is refused before any brightness check).
    const lit = textureZone(samples([3, 1.1, 1, 2], (i) => ({ level: i === 2 ? 0.4 : 0 })), OFF, step);
    expect(lit.status).toBe("uncertain");
    expect(lit.refusal).toMatch(/see-through/);
    // No screen in view (level 0): brightness against the plastic still refuses it.
    const dark = textureZone(samples([3, 1.1, 1, 2], (i) => ({ bright: i === 2 ? 1.3 : 1 })), OFF, step);
    expect(dark.status).toBe("uncertain");
    expect(dark.refusal).toMatch(/brightness/);
    // Solid plastic: read.
    expect(textureZone(samples([3, 1.1, 1, 2]), OFF, step).status).not.toBe("uncertain");
  });

  it("missing offsets add evidence, never make it: a flat zone with one or two offsets gone stays uncertain", () => {
    const flat = (gone: number[]) => OFF.flatMap((offset) => [1, 1.02, 0.98, 1].map((t) => ({ offset, texture: gone.includes(offset) ? null : t, level: 0, bright: 1 })));
    expect(textureZone(flat([0.06]), OFF, step).status).toBe("uncertain");
    expect(textureZone(flat([0.02, 0.06]), OFF, step).status).toBe("uncertain");
  });

  it("a smooth translucent film at −0.06 (truth +0.04) is never read as right: no lowering, no lowering shift", () => {
    for (const leak of [0.25, 0.5]) {
      const img = renderLadderPhoto(layout, () => 0.04, { film: (p) => (p.offset === OFF[0] ? leak : undefined) });
      const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
      expect(r.zones.every((z) => z.delta >= 0), `leak ${leak}`).toBe(true);
      expect(r.globalShift?.direction).not.toBe("lower");
      expect(r.summary.maxLower).toBe(0);
    }
    // A smooth film right below the answer (+0.02, truth +0.04) forms a valley: only the see-through
    // guard (brightness against the plastic; no bright screen in view, so the window level is 0) stops it.
    const img = renderLadderPhoto(layout, () => 0.04, { film: (p) => (p.offset === 0.02 ? 0.4 : undefined) });
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.zones.every((z) => z.status === "uncertain" && z.delta === 0)).toBe(true);
    expect(r.suggestion).toMatch(/Not read: zone 0,0: the smoothest patches \(0.02\) look see-through .*brightness/);
  });

  it("pure noise (no offset effect, per-patch log-texture σ 0.2…0.7) is almost never read", () => {
    let seed = 999;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    for (const sigma of [0.2, 0.4, 0.7]) {
      let reads = 0;
      const N = 2000;
      for (let t = 0; t < N; t++) {
        const s = OFF.flatMap((offset) => [0, 1, 2, 3].map(() => ({ offset, texture: Math.exp(gauss() * sigma), level: 0, bright: 1 })));
        if (textureZone(s, OFF, step).status !== "uncertain") reads++;
      }
      // v1.5.4 before the council: 25–45% of such zones were read, half at confidence 1; now ~8%
      // (TEXTURE_SEPARATION 3 SE: a stricter gate also refuses real in-zone tilts).
      expect(reads / N, `σ ${sigma}`).toBeLessThan(0.1);
    }
  });

  it("a blank zone with its +0.06 (or both positive) patches missing is not read", () => {
    for (const gone of [[0.06], [0.02, 0.06]]) {
      const img = renderLadderPhoto(layout, () => 0.04, { blankZones: [[0, 0]], missing: (p) => p.zx === 0 && p.zy === 0 && gone.includes(p.offset) });
      const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
      const z = r.zones.find((q) => q.zx === 0 && q.zy === 0)!;
      expect(z.status, JSON.stringify(gone)).toBe("uncertain");
      expect(z.delta).toBe(0);
    }
  });

  it("a one-sided ladder (−0.10…−0.02) read too close everywhere (truth +0.04) never lowers the nozzle", () => {
    const low = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, -0.06, -0.02] });
    const r = analyzeLadder({ image: renderLadderPhoto(low, () => 0.04), layout: low, mesh, annotate: false });
    expect(r.zones.every((z) => z.delta >= 0)).toBe(true);
    expect(r.summary.maxLower).toBe(0);
    if (r.globalShift) {
      expect(r.globalShift.direction).toBe("raise");
      expect(r.globalShift.atLeast).toBeGreaterThan(0);
    }
  });

  it("a global shift claims no more than the truth (±0.05 on a ±0.06 ladder)", () => {
    for (const truth of [0.05, -0.05]) {
      const r = analyzeLadder({ image: renderLadderPhoto(layout, () => truth), layout, mesh, annotate: false });
      if (!r.globalShift) continue;
      expect(Math.sign(r.globalShift.atLeast)).toBe(Math.sign(truth));
      expect(Math.abs(r.globalShift.atLeast)).toBeLessThanOrEqual(Math.abs(truth) + 1e-9);
    }
  });

  describe("round 2", () => {
    const squareCorners = (side: number) => {
      const b = 60 + side;
      return { width: b + 60, height: b + 60, corners: { frontLeft: { x: 60, y: b }, frontRight: { x: b, y: b }, backRight: { x: b, y: 60 }, backLeft: { x: 60, y: 60 } } };
    };

    it("a one-sided ladder's edge reading never moves the nozzle the wrong way (−0.10/−0.03/−0.025, truth +0.03)", () => {
      const low = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, -0.03, -0.025] });
      const r = analyzeLadder({ image: renderLadderPhoto(low, () => 0.03), layout: low, mesh, annotate: false });
      expect(r.zones.every((z) => z.delta >= 0)).toBe(true);
      expect(r.summary.maxLower).toBe(0);
    });

    it("both positive offsets missing in one zone (truth +0.02): that zone is not read", () => {
      for (const truth of [0.02, 0.04]) {
        const img = renderLadderPhoto(layout, () => truth, { missing: (p) => p.zx === 1 && p.zy === 1 && p.offset > 0 });
        const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
        const z = r.zones.find((q) => q.zx === 1 && q.zy === 1)!;
        expect(z.status, `truth ${truth}`).toBe("uncertain");
        expect(r.deltas.flat().every((v) => v >= 0)).toBe(true);
      }
    });

    it("unresolved extrusion lines (2.2 px/mm, one pixel per line pitch) are refused, not read", () => {
      for (const truth of [-0.03, 0.03]) {
        const r = analyzeLadder({ image: renderLadderPhoto(layout, () => truth, { supersample: 2, ...squareCorners(523) }), layout, mesh, annotate: false });
        expect(r.zones.every((z) => z.status === "uncertain")).toBe(true);
        expect(r.globalShift).toBeNull();
        expect(r.suggestion).toMatch(/px per mm on the sheet/);
      }
    });

    it("at the 2-pixels-per-pitch point (4.45 px/mm), area-sampled pixels still read the right sign", () => {
      for (const truth of [-0.03, 0.03]) {
        const r = analyzeLadder({ image: renderLadderPhoto(layout, () => truth, { supersample: 2, ...squareCorners(1045) }), layout, mesh, annotate: false });
        const read = r.zones.filter((z) => z.status !== "uncertain");
        expect(read.length, `truth ${truth}`).toBeGreaterThanOrEqual(5);
        for (const z of read) expect(Math.sign(z.delta), `truth ${truth}`).toBe(Math.sign(truth));
      }
    });

    it("no global shift when readable zones contradict it (two columns −0.05, one +0.12)", () => {
      const r = analyzeLadder({ image: renderLadderPhoto(layout, (x) => (x < layout.zones[1].rect.x1 ? -0.05 : 0.12)), layout, mesh, annotate: false });
      expect(r.globalShift).toBeNull();
      expect(detectGlobalShift([
        { status: "out_of_range", direction: "lower", delta: -0.06, beyond: -0.04 },
        { status: "out_of_range", direction: "lower", delta: -0.06, beyond: -0.04 },
        { status: "ok", delta: 0.03 },
      ] as unknown as Parameters<typeof detectGlobalShift>[0])).toBeNull();
    });

    it("uneven spacing: the global bound uses the end's own spacing (−0.10/−0.01/0/0.01, truth −0.07)", () => {
      const uneven = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, -0.01, 0, 0.01] });
      const r = analyzeLadder({ image: renderLadderPhoto(uneven, () => -0.07), layout: uneven, mesh, annotate: false });
      if (r.globalShift) {
        expect(r.globalShift.direction).toBe("lower");
        expect(r.globalShift.atLeast).toBeGreaterThanOrEqual(-0.07);
      }
    });

    it("a weak too-high response (asymmetric texture) does not pull a slightly-high zone to a raise", () => {
      let seed = 77;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
      const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
      // Log-texture slope per mm: too close 15, too high 5 or 3 (real v1.5.1 zone 2,0: ~14 vs ~5.6).
      for (const [hi, truth, limit] of [[5, -0.02, 0.05], [5, -0.03, 0.05], [3, -0.03, 0.1]] as const) {
        let wrong = 0;
        const N = 1000;
        for (let k = 0; k < N; k++) {
          const s = OFF.flatMap((o) => [0, 1, 2, 3].map(() => ({ offset: o, texture: Math.exp(15 * Math.max(0, truth - o) + hi * Math.max(0, o - truth) + 0.12 * gauss()), level: 0, bright: 1 })));
          const f = textureZone(s, OFF, step);
          if (f.status !== "uncertain" && f.delta > 0.005) wrong++;
        }
        // The symmetric V alone: 9% / 1% / 24% (and 93% at truth −0.01, which stays ambiguous: half a step).
        expect(wrong / N, `high slope ${hi}, truth ${truth}`).toBeLessThan(limit);
      }
      const img = renderLadderPhoto(layout, () => -0.03, { highGain: 0.3 });
      const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
      expect(r.zones.every((z) => z.delta <= 0.005)).toBe(true);
    });

    it("one patch per offset (a torn zone): the scatter cannot be estimated, so the zone is not read", () => {
      const s = OFF.map((offset, i) => ({ offset, texture: [3, 1, 1.5, 2.5][i], level: 0, bright: 1 }));
      expect(textureZone(s, OFF, step).status).toBe("uncertain");
    });
  });
  describe("round 3", () => {
    it("three quarters of the patches missing: still detected as missing (the plastic level is not the bare screen)", () => {
      for (const [truth, missing] of [
        [-0.12, (p: (typeof layout.patches)[number]) => p.zy > 0 || p.offset === 0.06],
        [-0.1, (p: (typeof layout.patches)[number]) => p.offset > -0.06],
      ] as const) {
        const r = analyzeLadder({ image: renderLadderPhoto(layout, () => truth, { missing }), layout, mesh, annotate: false });
        expect(r.summary.missingPatches).toBe(layout.patches.filter(missing).length);
        expect(r.globalShift?.direction).not.toBe("raise");
        expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
      }
    });

    it("JPEG-flattened smooth patches (texture 0) still count: quality 40 keeps the sign", () => {
      for (const [truth, opts] of [[0.02, {}], [-0.03, { highGain: 0.3 }]] as const) {
        const src = renderLadderPhoto(layout, () => truth, opts);
        const image = decodeImage(jpeg.encode(src, 40).data);
        const r = analyzeLadder({ image, layout, mesh, annotate: false });
        expect(r.zones.flatMap((z) => z.patches).some((p) => p.texture === 0)).toBe(true);
        for (const z of r.zones) if (z.status !== "uncertain") expect(Math.sign(z.delta), `truth ${truth}`).toBe(Math.sign(truth));
      }
    });

    it("the global bound is the smallest readable correction, and a correct column vetoes the shift", () => {
      const split = (a: number, b: number) => (x: number) => (x < layout.zones[1].rect.x1 ? a : b);
      const r1 = analyzeLadder({ image: renderLadderPhoto(layout, split(-0.06, -0.01)), layout, mesh, annotate: false });
      if (r1.globalShift) expect(r1.globalShift.atLeast).toBeGreaterThanOrEqual(-0.02);
      const r2 = analyzeLadder({ image: renderLadderPhoto(layout, split(-0.05, 0)), layout, mesh, annotate: false });
      expect(r2.globalShift).toBeNull();
    });

    it("a tall, narrow sheet (200×300 bed) filters each axis at its own scale: near 0 never reads +0.03", () => {
      const tall = generateLayout({ bedX: 200, bedY: 300, ...defaultZones(200, 300, {}) });
      const w = tall.sheet.x1 - tall.sheet.x0;
      const h = tall.sheet.y1 - tall.sheet.y0;
      const W = Math.round(w * 6);
      const H = Math.round(h * 6);
      for (const [truth, max] of [[-0.005, 0.015], [0, 0.015], [-0.03, 0]] as const) {
        const img = renderLadderPhoto(tall, () => truth, { supersample: 2, width: W + 120, height: H + 120, corners: { frontLeft: { x: 60, y: 60 + H }, frontRight: { x: 60 + W, y: 60 + H }, backRight: { x: 60 + W, y: 60 }, backLeft: { x: 60, y: 60 } } });
        const r = analyzeLadder({ image: img, layout: tall, mesh, annotate: false });
        const read = r.zones.filter((z) => z.status !== "uncertain");
        expect(read.length, `truth ${truth}`).toBeGreaterThanOrEqual(6);
        // v1.5.4 round 3 before the fix: truth −0.005 and 0 read +0.03 at confidence 1 in every zone.
        for (const z of read) expect(z.delta, `truth ${truth}`).toBeLessThanOrEqual(max);
      }
    });

    it("exactly 2 px per line pitch: a 0.05° rotation (any hand-held photo) breaks the phase lock and reads the right sign", () => {
      // Exactly 2.000 px per 0.45 mm pitch, 0° and one sub-pixel phase: 4 zones read +0.01 (a quarter step)
      // for truth −0.03 on the area-sampled renderer; 4.4 and 4.5 px/mm, other phases and any rotation ≥ 0.05° read right.
      const side = ((layout.sheet.x1 - layout.sheet.x0) * 2) / 0.45;
      const a = (0.05 * Math.PI) / 180;
      const c = 60 + side / 2;
      const rot = (x: number, y: number) => ({ x: c + (x - c) * Math.cos(a) - (y - c) * Math.sin(a), y: c + (x - c) * Math.sin(a) + (y - c) * Math.cos(a) });
      const b = 60 + side;
      const image = renderLadderPhoto(layout, () => -0.03, { supersample: 2, width: 1180, height: 1180, corners: { frontLeft: rot(60, b), frontRight: rot(b, b), backLeft: rot(60, 60), backRight: rot(b, 60) } });
      const r = analyzeLadder({ image, layout, mesh, annotate: false });
      for (const z of r.zones) if (z.status !== "uncertain") expect(z.delta).toBeLessThan(0);
    });
  });

  describe("round 4", () => {
    it("nearly every patch missing (95%+): the plastic level comes from the dark class, nothing reads a raise", () => {
      // Before: 137/144 and 552/576 missing read as 0 missing; +0.03 at confidence 1, and "raise ≥ 0.04 globally" (truth −0.12).
      const six = generateLayout({ bedX: 245, bedY: 245, zonesX: 6, zonesY: 6 });
      for (const [lay, missing] of [
        [layout, (p: (typeof layout.patches)[number]) => p.zx > 0 || p.zy > 0 || p.k > 1 || (p.k === 1 && p.i >= 3)],
        [six, (p: (typeof layout.patches)[number]) => p.zy > 0 || p.zx >= 2 || p.k >= 3],
      ] as const) {
        const r = analyzeLadder({ image: renderLadderPhoto(lay, () => -0.12, { missing }), layout: lay, mesh, annotate: false });
        expect(r.summary.missingPatches).toBe(lay.patches.filter(missing).length);
        expect(r.globalShift?.direction).not.toBe("raise");
        expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
      }
    });

    it("a shadow over part of the sheet is not taken for the plastic level: nothing goes missing, the zones read", () => {
      // Round 3's p5 fallback (and a plain two-class split) took the 16 shadowed windows as the plastic: 128 of 144 missing.
      const C = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
      for (const truth of [-0.03, 0.02]) {
        const base = renderLadderPhoto(layout, () => truth, { supersample: 2 });
        for (const gain of [0.6, 0.75]) {
          const img = { ...base, data: new Uint8Array(base.data) };
          for (let y = 90; y < 520; y++) for (let x = 1120; x < 1600; x++) for (let c = 0; c < 3; c++) img.data[(y * img.width + x) * 4 + c] = Math.round(img.data[(y * img.width + x) * 4 + c] * gain);
          const r = analyzeLadder({ image: img, layout, mesh, corners: C, annotate: false });
          expect(r.summary.missingPatches, `truth ${truth} gain ${gain}`).toBe(0);
          const read = r.zones.filter((z) => z.status !== "uncertain");
          expect(read.length).toBeGreaterThanOrEqual(8);
          for (const z of read) expect(Math.sign(z.delta)).toBe(Math.sign(truth));
        }
      }
    });

    it("~3 px per line pitch (210 mm bed): the fine filter keeps the lines, truth −0.04 never reads a raise", () => {
      // Before: a 3-px noise box cancelled the 0.45 mm lines; seeds 1 and 2 read +0.008/+0.010 at confidence 1.
      const small = generateLayout({ bedX: 210, bedY: 210, ...defaultZones(210, 210, {}) });
      for (const seed of [1, 2]) {
        const r = analyzeLadder({ image: renderLadderPhoto(small, () => -0.04, { supersample: 2, seed }), layout: small, mesh, annotate: false });
        const read = r.zones.filter((z) => z.status !== "uncertain");
        expect(read.length).toBeGreaterThanOrEqual(6);
        for (const z of read) expect(Math.abs(z.delta + 0.04), `seed ${seed}`).toBeLessThanOrEqual(step / 2);
      }
    });

    it("an uneven ladder: a zone inside a wide gap bounds the global shift only to the ladder's resolution", () => {
      // Offsets −0.10, −0.08, −0.06, +0.06, +0.08, +0.10: two columns beyond −0.10, one at −0.015 read inside the 0.12 gap.
      // Before: the clamp used the mean step (−0.05) and the global said "lower by at least 0.05" (0.035 too much).
      const offsets = [-0.1, -0.08, -0.06, 0.06, 0.08, 0.1];
      const V = (t: number) => textureZone(offsets.flatMap((o) => Array.from({ length: 6 }, () => ({ offset: o, texture: 1 + 70 * Math.abs(o - t) }))), offsets, 0.04);
      for (const sign of [-1, 1]) {
        const end = V(sign * 0.1);
        const mid = V(sign * 0.015);
        expect(Math.abs(mid.delta)).toBeLessThanOrEqual(0.03 + 1e-9);
        const zr = (f: typeof end) => ({ zx: 0, zy: 0, patches: [], ...f, smoothest: f.smoothest ?? undefined }) as Parameters<typeof detectGlobalShift>[0][number];
        expect(detectGlobalShift([zr(end), zr(end), zr(mid)], offsets)).toBeNull();
      }
      const uneven = generateLayout({ bedX: 245, bedY: 245, zonesX: 3, zonesY: 3, offsets });
      for (const sign of [-1, 1]) {
        const r = analyzeLadder({ image: renderLadderPhoto(uneven, (x) => sign * (x < uneven.zones[1].rect.x1 ? 0.1 : 0.015)), layout: uneven, mesh, annotate: false });
        if (r.globalShift) expect(Math.abs(r.globalShift.atLeast)).toBeLessThanOrEqual(0.015);
      }
    });

    it("a blurred, JPEG-compressed photo: too little line texture, refused rather than read with the wrong sign", () => {
      // Before: σ 2 px blur + JPEG 65, truth −0.05: four of five readable zones read +0.010…+0.023 at confidence 0.70–0.83.
      const src = renderLadderPhoto(layout, () => -0.05, { supersample: 2 });
      const blur = (img: typeof src, sigma: number) => {
        const n = Math.ceil(sigma * 3);
        const { width: w, height: h } = img;
        const wt = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-((i - n) ** 2) / (2 * sigma * sigma)));
        const den = wt.reduce((a, b) => a + b);
        const tmp = new Float32Array(img.data.length);
        const out = new Uint8Array(img.data);
        for (let y = n; y < h - n; y++) for (let x = n; x < w - n; x++) for (let c = 0; c < 3; c++) {
          const i = 4 * (y * w + x) + c;
          let t = 0;
          for (let j = -n; j <= n; j++) t += img.data[i + 4 * j] * wt[j + n];
          tmp[i] = t / den;
        }
        for (let y = n; y < h - n; y++) for (let x = n; x < w - n; x++) for (let c = 0; c < 3; c++) {
          const i = 4 * (y * w + x) + c;
          let t = 0;
          for (let j = -n; j <= n; j++) t += tmp[i + 4 * w * j] * wt[j + n];
          out[i] = Math.round(t / den);
        }
        return { ...img, data: out };
      };
      const image = decodeImage(jpeg.encode(blur(src, 2), 65).data);
      const r = analyzeLadder({ image, layout, mesh, annotate: false });
      for (const z of r.zones) if (z.status !== "uncertain") expect(z.delta).toBeLessThanOrEqual(0);
      expect(r.globalShift?.direction).not.toBe("raise");
      expect(r.suggestion).toMatch(/too blurred|too little line texture/);
    });

    it("the texture floor itself: a zone whose roughest offset reads below 0.6 is refused", () => {
      const f = textureZone(OFF.flatMap((offset, i) => [0.97, 1, 1.03, 1].map((k) => ({ offset, texture: [0.55, 0.3, 0.25, 0.4][i] * k, level: 0, bright: 1 }))), OFF, step);
      expect(f.status).toBe("uncertain");
      expect(f.refusal).toMatch(/too little line texture/);
    });
  });

  describe("round 5", () => {
    const gain = (img: ReturnType<typeof renderLadderPhoto>, g: (x: number, y: number) => number) => {
      const out = { ...img, data: new Uint8Array(img.data) };
      for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) for (let c = 0; c < 3; c++) out.data[(y * out.width + x) * 4 + c] = Math.round(out.data[(y * out.width + x) * 4 + c] * g(x, y));
      return out;
    };

    it("uneven backlight (5–20 % gradients, linear or radial) with most patches missing: still detected, nothing reads a raise", () => {
      // Before: a 5–10 % gradient hid 108/137/552 missing patches; +0.02…+0.06 at confidence 1, "raise ≥ 0.04 globally" (truth −0.12).
      const six = generateLayout({ bedX: 245, bedY: 245, zonesX: 6, zonesY: 6 });
      type P = (typeof layout.patches)[number];
      const cases: [typeof layout, (p: P) => boolean, number, "x" | "r"][] = [
        [layout, (p) => p.k > 0, 0.9, "x"],
        [layout, (p) => p.zx > 0 || p.zy > 0 || p.k > 1 || (p.k === 1 && p.i >= 3), 0.8, "x"],
        [layout, (p) => p.k > 0, 0.8, "r"],
        [six, (p) => p.zy > 0 || p.zx >= 2 || p.k >= 3, 0.94, "x"],
      ];
      for (const [lay, missing, lo, mode] of cases) {
        const base = renderLadderPhoto(lay, () => -0.12, { missing });
        const W = base.width;
        const H = base.height;
        const img = gain(base, (x, y) => (mode === "x" ? 1 - ((1 - lo) * x) / W : 1 - (1 - lo) * (Math.hypot(x - W / 2, y - H / 2) / Math.hypot(W / 2, H / 2)) ** 2));
        const r = analyzeLadder({ image: img, layout: lay, mesh, annotate: false });
        expect(r.summary.missingPatches, `${lo} ${mode}`).toBe(lay.patches.filter(missing).length);
        expect(r.globalShift?.direction).not.toBe("raise");
        expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
      }
    });

    it("offsets more than 0.05 mm apart: new ladders refuse them, the wider-ladder advice never suggests them, a zone next to such a gap is not read", () => {
      expect(offsetsProblem([-0.1, -0.04, 0.08, 0.1])).toMatch(/at most 0.05 mm apart/);
      expect(offsetsProblem(DEFAULT_LADDER.offsets)).toBeNull();
      for (const [o, frame] of [[DEFAULT_LADDER.offsets, true], [[-0.06, -0.01, 0.04, 0.09], false], [[-0.1, -0.05, 0, 0.05, 0.1], false]] as const)
        for (const [lower, raise] of [[true, false], [false, true], [true, true]]) {
          const w = widerOffsets([...o], lower, raise, 0.2, frame);
          for (let i = 1; i < w.length; i++) expect(w[i] - w[i - 1]).toBeLessThanOrEqual(0.05 + 1e-9);
        }
      // Before: offsets −0.10, −0.04, +0.08, +0.10 with a weak too-high response read truth −0.01 as +0.085 at confidence 1.
      const offs = [-0.1, -0.04, 0.08, 0.1];
      const uneven = generateLayout({ bedX: 245, bedY: 245, zonesX: 3, zonesY: 3, offsets: offs });
      const r = analyzeLadder({ image: renderLadderPhoto(uneven, (x) => (x < uneven.zones[1].rect.x1 ? 0.1 : -0.01), { supersample: 2, highGain: 0.3 }), layout: uneven, mesh, annotate: false });
      for (const z of r.zones.filter((q) => q.zx === 2)) {
        expect(z.status).toBe("uncertain");
        expect(z.delta).toBe(0);
      }
      expect(r.suggestion).toMatch(/more than 0.05 mm away/);
      // The refused column vetoes the "raise ≥ 0.08 everywhere" the other two columns would give.
      expect(r.globalShift).toBeNull();
    });

    it("the refinement never crosses 0 from the smoothest read offset", () => {
      // Offsets −0.10, −0.055, −0.005, +0.045 (gaps ≤ 0.05), too close 7× steeper than too high: before, every truth
      // −0.02…−0.005 read +0.014 at confidence 1 (the quarter-gap slack carried it across 0).
      const offs = [-0.1, -0.055, -0.005, 0.045];
      for (const t of [-0.02, -0.01, -0.005]) {
        const tex = (o: number) => 1 + (o < t ? 70 * (t - o) : 10 * (o - t));
        const f = textureZone(offs.flatMap((o) => [0.97, 1, 1.03, 1].map((k) => ({ offset: o, texture: tex(o) * k, level: 0, bright: 1 }))), offs, 0.04);
        expect(f.delta, `truth ${t}`).toBeLessThanOrEqual(0);
      }
    });

    it("the global shift needs EVERY readable zone beyond the end, is bounded by the end's neighbour, and an uncertain zone read inside vetoes it", () => {
      // Before: default ladder, columns +0.06/+0.06/+0.03 with a weak too-high response → "raise ≥ 0.04" (the +0.03 column read in range).
      const split = (a: number, b: number) => (x: number) => (x < layout.zones[1].rect.x1 ? a : b);
      const r = analyzeLadder({ image: renderLadderPhoto(layout, split(0.06, 0.03), { supersample: 2, highGain: 0.2 }), layout, mesh, annotate: false });
      expect(r.globalShift).toBeNull();
      const zr = (status: ZoneStatus, smoothest: number, delta = 0) => ({ zx: 0, zy: 0, delta, gx: 0, gy: 0, gradientFitted: false, status, confidence: status === "uncertain" ? 0 : 1, residual: 0, patches: [], smoothest, ...(status === "out_of_range" ? { direction: "raise" as const } : {}) });
      expect(detectGlobalShift([zr("out_of_range", 0.06, 0.06), zr("out_of_range", 0.06, 0.06)], OFF)).toMatchObject({ direction: "raise", atLeast: 0.02 });
      expect(detectGlobalShift([zr("out_of_range", 0.06, 0.06), zr("out_of_range", 0.06, 0.06), zr("uncertain", 0.02)], OFF)).toBeNull();
      expect(detectGlobalShift([zr("out_of_range", 0.06, 0.06), zr("out_of_range", 0.06, 0.06), zr("uncertain", 0.06)], OFF)).toBeNull(); // round 7
    });

    it("a blurred photo is refused by its own sharpness (the sheet's edge), the real photos pass", () => {
      // Before: σ 1.6 px + JPEG 40, truth −0.045: seed 1 read +0.014/+0.011/+0.013 at confidence 0.83–0.92 (roughest medians ≥ 0.6).
      const blur = (img: ReturnType<typeof renderLadderPhoto>, sigma: number) => {
        const n = Math.ceil(sigma * 3);
        const { width: w, height: h } = img;
        const wt = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-((i - n) ** 2) / (2 * sigma * sigma)));
        const den = wt.reduce((a, b) => a + b);
        const tmp = new Float32Array(img.data.length);
        const out = new Uint8Array(img.data);
        for (let y = n; y < h - n; y++) for (let x = n; x < w - n; x++) for (let c = 0; c < 3; c++) {
          const i = 4 * (y * w + x) + c;
          let t = 0;
          for (let j = -n; j <= n; j++) t += img.data[i + 4 * j] * wt[j + n];
          tmp[i] = t / den;
        }
        for (let y = n; y < h - n; y++) for (let x = n; x < w - n; x++) for (let c = 0; c < 3; c++) {
          const i = 4 * (y * w + x) + c;
          let t = 0;
          for (let j = -n; j <= n; j++) t += tmp[i + 4 * w * j] * wt[j + n];
          out[i] = Math.round(t / den);
        }
        return { ...img, data: out };
      };
      for (const [seed, sigma] of [[1, 1.6], [5, 1.6], [1, 1.4]] as const) {
        const image = decodeImage(jpeg.encode(blur(renderLadderPhoto(layout, () => -0.045, { supersample: 2, seed }), sigma), 40).data);
        const r = analyzeLadder({ image, layout, mesh, annotate: false });
        expect(r.zones.every((z) => z.status === "uncertain" && z.delta === 0), `seed ${seed} σ ${sigma}`).toBe(true);
        expect(r.suggestion).toMatch(/too blurred/);
      }
      const sharp = renderLadderPhoto(layout, () => -0.045, { supersample: 2 });
      const rs = analyzeLadder({ image: sharp, layout, mesh, annotate: false });
      const sb = seamBlurMm(rectify(sharp, rs.corners, LADDER_ANALYSIS_SIZE), layout);
      expect(Math.max(sb.x!, sb.y!)).toBeLessThanOrEqual(0.2);
      const noribs = { backLeft: { x: 135, y: 82 }, backRight: { x: 1281, y: 92 }, frontRight: { x: 1285, y: 1218 }, frontLeft: { x: 178, y: 1210 } };
      for (const [id, corners] of [["ladder-v153", undefined], ["ladder-v151", undefined], ["ladder-v14-noribs", noribs]] as const) {
        const lay = validateLayout(JSON.parse(fixtureText(`${id}-layout.json`)));
        const image = fixtureImage(`${id}-backlit.jpg`);
        const r = analyzeLadder({ image, layout: lay, mesh, corners, annotate: false });
        const b = seamBlurMm(rectify(image, r.corners, LADDER_ANALYSIS_SIZE), lay);
        // Real photos so far: 0–0.32 mm on either axis.
        expect(b.x, id).not.toBeNull();
        expect(Math.max(b.x!, b.y!), id).toBeLessThanOrEqual(0.36);
        expect(r.suggestion, id).not.toMatch(/too blurred/);
      }
    }, 300_000); // ~30 s alone (four real photos + blurred copies); 133 s under load once
  });
});
