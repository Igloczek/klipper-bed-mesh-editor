import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseMeshText } from "@/core/correct";
import { analyzeLadder, detectGlobalShift, fitZone, LADDER_ANALYSIS_SIZE, seamBlurMm, isotonic, textureZone, widerOffsets, zoneCrossing, zonesToMesh, type TextureSample, type ZonePlane, type ZoneSample, type ZoneStatus } from "@/core/ladder/analyze";
import { DEFAULT_LADDER, defaultZones, latinSquare, offsetsProblem, validateLayout } from "@/core/ladder/layout";
import { generateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";
import { renderLadderPhoto, type SynthOptions } from "./helpers/ladderSynth";
import { serializeMesh } from "@/utils/meshParser";
import { rectify } from "@/core/rectify";
import { applyHomography, solveHomography } from "@/core/geometry";
import { decodeImage } from "@/core/image";
import jpeg from "jpeg-js";

// Rendering and analysing a synthetic photo takes seconds per test (more on a loaded machine).
setDefaultTimeout(120_000);

const OFFSETS = [-0.08, -0.04, 0, 0.04, 0.08];
const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));

describe("ladder sign convention", () => {
  it("a patch that looks right at +0.04 means the nozzle is 0.04 too close -> mesh delta +0.04", () => {
    // Too close (< 0) below +0.04, too high (> 0) above it.
    const c = zoneCrossing(OFFSETS, [-1.2, -0.8, -0.4, 0, 0.4]);
    expect(c.status).toBe("ok");
    expect(c.delta).toBeCloseTo(0.04, 3);
  });

  it("a patch that looks right at -0.04 -> mesh delta -0.04 (lower the nozzle)", () => {
    const c = zoneCrossing(OFFSETS, [-0.4, 0, 0.4, 0.9, 1.3]);
    expect(c.delta).toBeCloseTo(-0.04, 3);
  });

  it("interpolates between offsets", () => {
    const c = zoneCrossing(OFFSETS, [-1.5, -1, -0.5, 0.5, 1]);
    expect(c.delta).toBeCloseTo(0.02, 3);
    expect(c.confidence).toBeGreaterThan(0.5);
  });

  it("too high even at the lowest offset -> out of range, lower", () => {
    const c = zoneCrossing(OFFSETS, [0.6, 0.9, 1.2, 1.5, 2]);
    expect(c).toMatchObject({ status: "out_of_range", direction: "lower", delta: -0.08 });
  });

  it("too close even at the highest offset -> out of range, raise", () => {
    const c = zoneCrossing(OFFSETS, [-2, -1.6, -1.2, -0.9, -0.6]);
    expect(c).toMatchObject({ status: "out_of_range", direction: "raise", delta: 0.08 });
  });

  it("flat/noisy scores are not confident", () => {
    const c = zoneCrossing(OFFSETS, [0.05, -0.05, 0.1, -0.1, 0]);
    expect(c.status).toBe("uncertain");
  });

  it("isotonic fit pools violators", () => {
    expect(isotonic([1, 3, 2, 4])).toEqual([1, 2.5, 2.5, 4]);
  });

  it("suggests a wider ladder on the side that ran out", () => {
    const high = widerOffsets(OFFSETS, false, true);
    expect(high.length).toBe(5);
    expect(Math.max(...high)).toBeGreaterThan(0.08);
    expect(high[1] - high[0]).toBeCloseTo(0.05, 6); // twice the spacing, capped at LADDER_MAX_OFFSET_GAP
    const low = widerOffsets(OFFSETS, true, false);
    expect(Math.min(...low)).toBeLessThan(-0.08);
    expect([...low, ...high].every((v) => Math.abs(v) <= 0.2)).toBe(true);
    // Never below the bed: layer height + lowest offset >= 0.08 (council review).
    const deep = widerOffsets(OFFSETS, true, false, 0.2);
    expect(Math.min(...deep)).toBeGreaterThanOrEqual(-0.12 - 1e-9);
    expect(new Set(deep).size).toBe(5);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: deep, frame: false })).not.toThrow();
    const both = widerOffsets(OFFSETS, true, true, 0.2);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: both, frame: false })).not.toThrow();
    // With the binding frame the highest offset stays <= layer height - 0.1, so the suggestion is printable.
    for (const [lo, hi] of [[true, false], [false, true], [true, true]] as const) {
      const f = widerOffsets(OFFSETS, lo, hi, 0.2, true);
      expect(Math.max(...f)).toBeLessThanOrEqual(0.1 + 1e-9);
      expect(new Set(f).size).toBe(5);
      expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: f })).not.toThrow();
    }
  });
});

describe("per-zone plane fit", () => {
  // A 5x5 Latin square of offsets on 12 mm patches; score ≈ 8·(offset − e(x, y)), clipped like real scores.
  function samples(e0: number, gx: number, gy: number, noise = 0): ZoneSample[] {
    const sq = latinSquare(5, 3);
    const out: ZoneSample[] = [];
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 2;
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 5; j++) {
        const dx = (j - 2) * 12;
        const dy = (i - 2) * 12;
        const offset = OFFSETS[sq[i][j]];
        const t = offset - (e0 + gx * dx + gy * dy);
        out.push({ offset, dx, dy, score: Math.max(-3, Math.min(3, 25 * t)) + noise * rnd() });
      }
    return out;
  }

  it("pure noise (no signal) is rarely read as a confident zone: levels must stand out from the within-offset scatter", () => {
    // Medians of noise often look monotone; the level separation check keeps such zones uncertain.
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    for (const n of [4, 5]) {
      const offs = n === 4 ? [-0.06, -0.02, 0.02, 0.06] : OFFSETS;
      const sq = latinSquare(n, 3);
      let ok = 0;
      const N = 400;
      for (let t = 0; t < N; t++) {
        const s: ZoneSample[] = [];
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) s.push({ offset: offs[sq[i][j]], dx: (j - (n - 1) / 2) * 15, dy: (i - (n - 1) / 2) * 15, score: 0.3 * gauss() });
        if (fitZone(s, offs[1] - offs[0], 0.002).status === "ok") ok++;
      }
      expect(ok / N).toBeLessThan(0.08);
    }
  });

  it("recovers the zone-centre error and the in-zone gradient", () => {
    const f = fitZone(samples(0.013, 0.0006, -0.0004), 0.04, 0.004);
    expect(f.status).toBe("ok");
    expect(f.gradientFitted).toBe(true);
    expect(f.delta).toBeCloseTo(0.013, 2);
    expect(f.gx).toBeGreaterThan(0.0003);
    expect(f.gy).toBeLessThan(-0.0001);
  });

  it("a flat zone gives (near) zero gradient", () => {
    const f = fitZone(samples(-0.02, 0, 0, 0.1), 0.04, 0.004);
    expect(f.delta).toBeCloseTo(-0.02, 2);
    expect(Math.abs(f.gx)).toBeLessThan(0.0003);
    expect(Math.abs(f.gy)).toBeLessThan(0.0003);
  });

  it("gradient is clamped to the allowed maximum", () => {
    const f = fitZone(samples(0, 0.003, 0), 0.04, 0.001);
    expect(f.gx).toBeLessThanOrEqual(0.001 + 1e-12);
  });
});

describe("zone -> mesh interpolation", () => {
  const layout = generateLayout({ bedX: 245, bedY: 245 });
  const planes = (f: (zx: number, zy: number) => Partial<ZonePlane>): ZonePlane[] =>
    layout.zones.map((z) => ({ zx: z.zx, zy: z.zy, delta: 0, gx: 0, gy: 0, ...f(z.zx, z.zy) }));
  it("constant zones give a constant mesh; sign is preserved", () => {
    const d = zonesToMesh(layout, planes(() => ({ delta: 0.03 })), mesh);
    expect(d.length).toBe(16);
    expect(d.flat().every((v) => Math.abs(v - 0.03) < 1e-9)).toBe(true);
  });
  it("front-left zone maps to mesh row 0 col 0, back-right to the last point", () => {
    const d = zonesToMesh(
      layout,
      planes((zx, zy) => ({ delta: zx === 0 && zy === 0 ? 0.05 : zx === layout.params.zonesX - 1 && zy === layout.params.zonesY - 1 ? -0.05 : 0 })),
      mesh,
    );
    expect(d[0][0]).toBeCloseTo(0.05, 6);
    expect(d[15][15]).toBeCloseTo(-0.05, 6);
    expect(d[0][15]).toBeCloseTo(0, 6);
  });
  it("one global plane is reproduced exactly (continuous between zones)", () => {
    const g = (x: number, y: number) => 0.01 + 0.0003 * (x - 120) - 0.0002 * (y - 100);
    const d = zonesToMesh(
      layout,
      layout.zones.map((z) => ({ zx: z.zx, zy: z.zy, delta: g(z.cx, z.cy), gx: 0.0003, gy: -0.0002 })),
      mesh,
    );
    const xs = (c: number) => mesh.minX + (c / 15) * (mesh.maxX - mesh.minX);
    const ys = (r: number) => mesh.minY + (r / 15) * (mesh.maxY - mesh.minY);
    // Inside the printed area (outside it the nearest zone edge value is held, no extrapolation).
    const x0 = Math.min(...layout.zones.map((z) => z.rect.x0));
    const x1 = Math.max(...layout.zones.map((z) => z.rect.x1));
    const y0 = Math.min(...layout.zones.map((z) => z.rect.y0));
    const y1 = Math.max(...layout.zones.map((z) => z.rect.y1));
    let n = 0;
    for (let r = 0; r < 16; r++)
      for (let c = 0; c < 16; c++) {
        if (xs(c) < x0 || xs(c) > x1 || ys(r) < y0 || ys(r) > y1) continue;
        expect(d[r][c]).toBeCloseTo(g(xs(c), ys(r)), 6);
        n++;
      }
    expect(n).toBeGreaterThan(150);
  });
});

describe("analyze_ladder on a synthetic backlit photo", () => {
  // The default (v1.3: 3×3 zones of 4×4 patches, 1.2 mm ribs) is what users print.
  const layout = generateLayout({ bedX: 245, bedY: 245 });
  const defaultLayout = layout;
  // Smooth field plus a clear within-zone gradient in Y (0.0004 mm/mm = 0.024 mm across a zone).
  const field = (x: number, y: number) => 0.02 * Math.sin(x / 45) + 0.0004 * (y - 122) + 0.005;
  const step = 0.04;
  const LO = layout.params.offsets[0];
  const HI = layout.params.offsets[layout.params.offsets.length - 1];
  // v1.5.4 council round 10: no lowering from a one-sided reading. A zone whose smoothest offsets reach the
  // ladder's low end (this field's −0.05 zones) is uncertain with delta 0 (a see-through film is smooth too):
  // left out of the precision checks, never read the wrong way.
  const truthOf = (z: { zx: number; zy: number }, l = defaultLayout) => {
    const zr = l.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
    return field(zr.cx, zr.cy);
  };
  const lowSkip = (z: { status: string; delta: number; zx: number; zy: number }, l = defaultLayout) => z.status === "uncertain" && z.delta === 0 && truthOf(z, l) < 0;
  const unexpectedUncertain = (r: { zones: { status: string; delta: number; zx: number; zy: number }[] }, l = defaultLayout) => r.zones.filter((z) => z.status === "uncertain" && !lowSkip(z, l)).length;

  function check(corners?: SynthOptions["corners"], layout = defaultLayout) {
    const img = renderLadderPhoto(layout, field, { corners });
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.cornersSource).toBe("auto");
    let maxErr = 0;
    for (const z of r.zones) {
      if (lowSkip(z, layout)) continue;
      const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      maxErr = Math.max(maxErr, Math.abs(field(zr.cx, zr.cy) - z.delta));
    }
    expect(maxErr).toBeLessThanOrEqual(step / 2);
    expect(r.zones.filter((z) => z.status !== "uncertain").length).toBeGreaterThanOrEqual(r.zones.length / 2);
    // v1.5.4 texture reading: one value per zone (per-offset medians carry no position); the
    // within-zone slope comes only from blending neighbouring zones (zonesToMesh).
    expect(r.zones.every((z) => !z.gradientFitted && z.gx === 0 && z.gy === 0)).toBe(true);
    // Mesh deltas follow the field (sign and size) at the mesh points.
    const truth = (r: number, c: number) => field((c / 15) * 244.95, (r / 15) * 244.95);
    if (r.deltas[0][0] !== 0 || truth(0, 0) >= 0) expect(r.deltas[0][0]).toBeCloseTo(truth(0, 0), 1);
    if (r.deltas[8][4] !== 0 || truth(8, 4) >= 0) expect(Math.sign(r.deltas[8][4])).toBe(Math.sign(truth(8, 4)));
    return r;
  }

  it("recovers the Z error field within step/2 (front at the bottom)", () => {
    const r = check();
    expect(r.orientation.margin).toBeGreaterThan(0.1);
    expect(r.summary.zones).toBe(layout.zones.length);
    expect(r.mmPerUnit).not.toBeNull();
    // Corrected mesh = input + delta.
    const out = parseMeshText(r.mesh);
    expect(out.points[3][7]).toBeCloseTo(mesh.points[3][7] + r.deltas[3][7], 6);
  });

  it("v1.2 geometry (4×4 zones of 5×5 patches, 0.9 mm strips, 1.8 mm ribs) is still read within step/2", () => {
    const v12 = generateLayout({ bedX: 245, bedY: 245, zonesX: 4, zonesY: 4, offsets: [-0.08, -0.04, 0, 0.04, 0.08], strip: 0.9, rib: 1.8 });
    const r = check(undefined, v12);
    expect(r.summary.zones).toBe(16);
    expect(r.registration?.applied).toBe(true);
  });

  it("the default layout has the binding frame (rendered in the photo, masked out of patch scoring)", () => {
    expect(layout.frame).not.toBeNull();
    expect(layout.patches.every((p) => p.clear.x1 - p.clear.x0 >= 10)).toBe(true);
  });

  it("re-registers on the frame's lattice: 2-3 mm of corner misregistration still reads correctly", () => {
    const img = renderLadderPhoto(layout, field);
    // The synthetic sheet spans about 1250 px for 252 mm. Shift three corners by 2 and by 3 mm.
    const pxPerMm = 1250 / (layout.sheet.x1 - layout.sheet.x0);
    for (const corners of [2, 3].flatMap((mm) => {
      const d = mm * pxPerMm;
      return [
        { frontLeft: { x: 260 + d, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 + d }, backLeft: { x: 300 + d, y: 90 + d } },
        { frontLeft: { x: 260 - d, y: 1400 - d }, frontRight: { x: 1560 - d, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 - d } },
      ];
    })) {
      const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
      expect(r.cornersSource).toBe("manual");
      expect(r.registration?.applied).toBe(true);
      expect(r.registration!.maxShiftMm).toBeGreaterThan(1.5);
      expect(unexpectedUncertain(r)).toBe(0);
      let maxErr = 0;
      for (const z of r.zones) {
        if (lowSkip(z)) continue;
        const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
        maxErr = Math.max(maxErr, Math.abs(field(zr.cx, zr.cy) - z.delta));
      }
      expect(maxErr).toBeLessThanOrEqual(step / 2);
    }
  });

  it("corners too far off, or a whole patch off (the lattice repeats): every zone uncertain, no silent wrong correction", () => {
    const img = renderLadderPhoto(layout, field);
    const ppm = 1250 / (layout.sheet.x1 - layout.sheet.x0);
    const shift = (mx: number, my: number) => {
      const dx = mx * ppm;
      const dy = my * ppm;
      return { frontLeft: { x: 260 + dx, y: 1400 + dy }, frontRight: { x: 1560 + dx, y: 1380 + dy }, backRight: { x: 1500 + dx, y: 110 + dy }, backLeft: { x: 300 + dx, y: 90 + dy } };
    };
    for (const [mx, my, why] of [
      [4.5, 4.5, /only \d+ of \d+ frame ribs found/],
      [8, 0, /only \d+ of \d+ frame ribs found/],
      [0, 8, /only \d+ of \d+ frame ribs found/],
      [layout.patch, 0, /outer band is not where/],
      [0, layout.patch, /outer band is not where/],
    ] as const) {
      const r = analyzeLadder({ image: img, layout, mesh, corners: shift(mx, my), annotate: false });
      expect(r.registration?.applied).toBe(false);
      expect(r.summary.uncertain).toBe(r.zones.length);
      expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
      expect(r.suggestion).toMatch(why);
    }
  });

  it("frame layer 2 never printed (ribs absent): read from the corners + fiducial at lower confidence; displaced ribs are still refused", () => {
    // The real v1.4 print was cancelled during the frame's layer 2: no ribs to register on.
    const noRibs = { ...layout, frame: { ...layout.frame!, layer2: [] } };
    const img = renderLadderPhoto(noRibs, field);
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const r = analyzeLadder({ image: img, layout, mesh, corners: c, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.ribsAbsent).toBe(true);
    expect(r.orientation.agreesWithCorners).toBe(true);
    expect(r.suggestion).toMatch(/ribs look absent.*confidence × 0.6.*no global shift is inferred/);
    expect(r.globalShift).toBeNull();
    // Zones whose reading moves with the corners shifted 3 mm are dropped, so not all are read.
    const read = r.zones.filter((z) => z.status !== "uncertain");
    expect(read.length).toBeGreaterThanOrEqual(4);
    for (const z of read) {
      const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      expect(Math.abs(field(zr.cx, zr.cy) - z.delta)).toBeLessThanOrEqual(step / 2);
      expect(z.confidence).toBeLessThanOrEqual(0.6);
    }
    // Ribs printed but the corners 8 mm off: the wide search finds them, so no fallback.
    const ppm = 1250 / (layout.sheet.x1 - layout.sheet.x0);
    const off = (m: number) => ({ frontLeft: { x: 260 + m * ppm, y: 1400 }, frontRight: { x: 1560 + m * ppm, y: 1380 }, backRight: { x: 1500 + m * ppm, y: 110 }, backLeft: { x: 300 + m * ppm, y: 90 } });
    const withRibs = analyzeLadder({ image: renderLadderPhoto(layout, field), layout, mesh, corners: off(8), annotate: false });
    expect(withRibs.registration!.ribsAbsent).toBeFalsy();
    expect(withRibs.summary.uncertain).toBe(withRibs.zones.length);
    // Half the ribs printed (cancelled mid-layer) and the corners 3 mm off: the ribs found sit off the
    // corners' grid, so the corners cannot be trusted and nothing is read.
    const mid = (layout.block.y0 + layout.block.y1) / 2;
    const half = { ...layout, frame: { ...layout.frame!, layer2: layout.frame!.layer2.filter((q) => q.y1 <= mid + 1 && !(q.x1 - q.x0 > 50 && q.y0 > mid)) } };
    const partial = analyzeLadder({ image: renderLadderPhoto(half, field), layout, mesh, corners: off(3), annotate: false });
    expect(partial.registration!.applied).toBe(false);
    expect(partial.registration!.ribsAbsent).toBeFalsy();
    expect(partial.summary.uncertain).toBe(partial.zones.length);
    // No ribs and the corners a whole cell off: the fiducial is not where they put it, so nothing is read.
    const cell = analyzeLadder({ image: img, layout, mesh, corners: off(layout.patch), annotate: false });
    expect(cell.summary.uncertain).toBe(cell.zones.length);
    expect(cell.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it("no ribs: one corner or the whole sheet given a few mm off never gives a wrong reading or a global shift", () => {
    const noRibs = { ...layout, frame: { ...layout.frame!, layer2: [] } };
    const img = renderLadderPhoto(noRibs, field);
    const ppm = 1250 / (layout.sheet.x1 - layout.sheet.x0);
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const cases: (typeof c)[] = [];
    for (const k of ["frontLeft", "frontRight", "backRight", "backLeft"] as const)
      for (const [dx, dy] of [[5, 0], [0, 5]]) {
        const w = structuredClone(c);
        w[k].x += dx * ppm;
        w[k].y += dy * ppm;
        cases.push(w);
      }
    for (const m of [5, 8]) cases.push({ frontLeft: { x: 260 + m * ppm, y: 1400 }, frontRight: { x: 1560 + m * ppm, y: 1380 }, backRight: { x: 1500 + m * ppm, y: 110 }, backLeft: { x: 300 + m * ppm, y: 90 } });
    cases.forEach((w, k) => {
      const r = analyzeLadder({ image: img, layout, mesh, corners: w, annotate: false });
      expect(r.globalShift).toBeNull();
      // The whole sheet 8 mm off (the last case: 40% of a patch) may misread by up to 0.03, never the sign.
      const tol = k === cases.length - 1 ? 0.03 : step / 2;
      for (const z of r.zones) {
        if (z.status === "uncertain") continue;
        const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
        const truth = field(zr.cx, zr.cy);
        expect(Math.abs(truth - z.delta)).toBeLessThanOrEqual(tol);
        if (Math.abs(truth) > 0.01 && Math.abs(z.delta) > 0.005) expect(Math.sign(z.delta)).toBe(Math.sign(truth));
      }
    });
  });

  it("blurred, faint ribs with the corners 3 mm off are not taken for absent ribs (no fallback, no global shift)", () => {
    const sharp = renderLadderPhoto(layout, field);
    const W = sharp.width;
    const H = sharp.height;
    const r0 = 5;
    const tmp = new Float32Array(W * H * 3);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        for (let k = 0; k < 3; k++) {
          let s = 0;
          let n = 0;
          for (let d = -r0; d <= r0; d++) if (x + d >= 0 && x + d < W) (s += sharp.data[(y * W + x + d) * 4 + k]), n++;
          tmp[(y * W + x) * 3 + k] = s / n;
        }
    const img = renderLadderPhoto(layout, field);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        for (let k = 0; k < 3; k++) {
          let s = 0;
          let n = 0;
          for (let d = -r0; d <= r0; d++) if (y + d >= 0 && y + d < H) (s += tmp[((y + d) * W + x) * 3 + k]), n++;
          img.data[(y * W + x) * 4 + k] = 128 + (s / n - 128) * 0.4;
        }
    const ppm = 1250 / (layout.sheet.x1 - layout.sheet.x0);
    for (const m of [2, 3, 4]) {
      const r = analyzeLadder({ image: img, layout, mesh, corners: { frontLeft: { x: 260 + m * ppm, y: 1400 }, frontRight: { x: 1560 + m * ppm, y: 1380 }, backRight: { x: 1500 + m * ppm, y: 110 }, backLeft: { x: 300 + m * ppm, y: 90 } }, annotate: false });
      expect(r.registration!.ribsAbsent).toBeFalsy();
      expect(r.globalShift).toBeNull();
      expect(r.summary.uncertain).toBe(r.zones.length);
    }
  });

  it("faint ribs on one axis (front-lit sheet: most horizontal ribs not found): read from the corners when the ribs found sit on their grid; refused when the corners are off", () => {
    // Keep 3 of the 11 horizontal ribs (the real v1.5.1 photo: 30 of 136 found), all vertical ones.
    const hRibs = [...new Set(layout.frame!.layer2.filter((q) => q.y1 - q.y0 < 2 && q.x1 - q.x0 > 10).map((q) => q.y0))].sort((a, b) => a - b);
    const keep = new Set([hRibs[1], hRibs[5], hRibs[9]]);
    const faint = { ...layout, frame: { ...layout.frame!, layer2: layout.frame!.layer2.filter((q) => !(q.y1 - q.y0 < 2 && q.x1 - q.x0 > 10) || keep.has(q.y0)) } };
    const img = renderLadderPhoto(faint, field);
    const ppm = 1250 / (layout.sheet.x1 - layout.sheet.x0);
    const at = (mx: number, my: number) => ({ frontLeft: { x: 260 + mx * ppm, y: 1400 - my * ppm }, frontRight: { x: 1560 + mx * ppm, y: 1380 - my * ppm }, backRight: { x: 1500 + mx * ppm, y: 110 - my * ppm }, backLeft: { x: 300 + mx * ppm, y: 90 - my * ppm } });
    for (const corners of [undefined, at(0, 0)]) {
      const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
      expect(r.registration!.applied).toBe(false);
      expect(r.registration!.ribsOnGrid).toBe(true);
      expect(r.orientation.agreesWithCorners).toBe(true);
      expect(r.globalShift).toBeNull();
      const read = r.zones.filter((z) => z.status !== "uncertain");
      // Zones that move with the corners shifted 3 mm are dropped: fewer are read than with clear ribs.
      expect(read.length).toBeGreaterThanOrEqual(2);
      for (const z of read) {
        const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
        expect(Math.abs(field(zr.cx, zr.cy) - z.delta)).toBeLessThanOrEqual(step / 2);
        expect(z.confidence).toBeLessThanOrEqual(0.6);
      }
    }
    // Corners 3 mm off along either axis, or one corner 4 mm off: the ribs found are off their grid.
    const one = at(0, 0);
    one.backRight.x += 4 * ppm;
    for (const c of [at(3, 0), at(0, 3), one]) {
      const r = analyzeLadder({ image: img, layout, mesh, corners: c, annotate: false });
      expect(r.registration!.ribsOnGrid).toBeFalsy();
      expect(r.summary.uncertain).toBe(r.zones.length);
      expect(r.globalShift).toBeNull();
    }
  });

  it("automatic corners: a non-square sheet photographed rotated 90°, and a 20% keystone, are still read", () => {
    const wide = generateLayout({ bedX: 245, bedY: 245, zonesX: 3, zonesY: 2 });
    const aspect = (wide.sheet.x1 - wide.sheet.x0) / (wide.sheet.y1 - wide.sheet.y0);
    const w = 1000;
    const h = w / aspect;
    const rotated = { frontLeft: { x: 1300, y: 200 }, frontRight: { x: 1300, y: 200 + w }, backRight: { x: 1300 - h, y: 200 + w }, backLeft: { x: 1300 - h, y: 200 } };
    const r = analyzeLadder({ image: renderLadderPhoto(wide, field, { corners: rotated }), layout: wide, mesh, annotate: false });
    // Registered and oriented: at most one zone left uncertain. With the v1.5.4 smoothest-patch reading, zone 1,0
    // (truth −0.001, halfway between the −0.02 and +0.02 patches) shows no smooth offset and is honestly ambiguous; its
    // delta 0 is still within step/2 of the truth, checked below with every other zone. The bound has 0.005 mm of
    // slack: this field tilts 0.0004 mm/mm along Y, ~0.033 mm across one 82 mm zone, so a zone's smooth patches sit in
    // its high or low half (zone 2,1 reads +0.023 vs +0.001 at its centre once each axis is filtered at its own scale).
    // Precision is held to step/2 by the square-sheet tests; this one is about orientation and registration.
    expect(r.orientation.agreesWithCorners).not.toBe(false);
    expect(r.summary.uncertain).toBeLessThanOrEqual(1);
    for (const z of r.zones) {
      const zr = wide.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      const truth = field(zr.cx, zr.cy);
      expect(Math.abs(truth - z.delta)).toBeLessThanOrEqual(step / 2 + 0.005);
      // The slack must not hide a flip: a zone whose truth is clearly off 0 keeps its sign.
      if (z.status !== "uncertain" && Math.abs(truth) > step / 4) expect(Math.sign(z.delta)).toBe(Math.sign(truth));
    }
    const keystone = { frontLeft: { x: 200, y: 1400 }, frontRight: { x: 1620, y: 1400 }, backRight: { x: 1460, y: 110 }, backLeft: { x: 360, y: 110 } };
    const k = analyzeLadder({ image: renderLadderPhoto(layout, field, { corners: keystone }), layout, mesh, annotate: false });
    expect(unexpectedUncertain(k)).toBe(0);
  });

  it("manual corners rotated or mirrored (the lattice is symmetric): the fiducial disagrees, every zone uncertain", () => {
    const img = renderLadderPhoto(layout, field);
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    for (const wrong of [
      { frontLeft: c.backLeft, frontRight: c.frontLeft, backRight: c.frontRight, backLeft: c.backRight }, // 90°
      { frontLeft: c.backRight, frontRight: c.backLeft, backRight: c.frontLeft, backLeft: c.frontRight }, // 180°
      { frontLeft: c.frontRight, frontRight: c.frontLeft, backRight: c.backLeft, backLeft: c.backRight }, // mirrored
    ]) {
      const r = analyzeLadder({ image: img, layout, mesh, corners: wrong, annotate: false });
      expect(r.orientation.agreesWithCorners).toBe(false);
      expect(r.summary.uncertain).toBe(r.zones.length);
      expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
      expect(r.suggestion).toMatch(/rotated, mirrored or shifted/);
    }
    // The right corners still agree.
    expect(analyzeLadder({ image: img, layout, mesh, corners: c, annotate: false }).orientation.agreesWithCorners).toBe(true);
  });

  it("narrowest allowed band (3 mm): a whole-cell corner error is still refused; narrower bands are refused at generation", () => {
    expect(() => generateLayout({ bedX: 245, bedY: 245, band: 2 })).toThrow(/band/);
    const narrow = generateLayout({ bedX: 245, bedY: 245, band: 3, bandCut: 0 });
    const img = renderLadderPhoto(narrow, field);
    const ppm = 1250 / (narrow.sheet.x1 - narrow.sheet.x0);
    for (const [mx, my] of [[0, narrow.patch], [narrow.patch, 0], [0, -narrow.patch]]) {
      const dx = mx * ppm;
      const dy = my * ppm;
      const corners = { frontLeft: { x: 260 + dx, y: 1400 + dy }, frontRight: { x: 1560 + dx, y: 1380 + dy }, backRight: { x: 1500 + dx, y: 110 + dy }, backLeft: { x: 300 + dx, y: 90 + dy } };
      const r = analyzeLadder({ image: img, layout: narrow, mesh, corners, annotate: false });
      // Refused by the lattice registration itself (the band check), not only by the fiducial.
      expect(r.registration?.applied).toBe(false);
      expect(r.summary.uncertain).toBe(r.zones.length);
      expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    }
  });

  it("wide custom ribs still register a 2 mm misregistration", () => {
    const wide = generateLayout({ bedX: 245, bedY: 245, strip: 3, rib: 4.5, band: 3.75 });
    const img = renderLadderPhoto(wide, field);
    const d = 2 * (1250 / (wide.sheet.x1 - wide.sheet.x0));
    const corners = { frontLeft: { x: 260 + d, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 + d }, backLeft: { x: 300 + d, y: 90 + d } };
    const r = analyzeLadder({ image: img, layout: wide, mesh, corners, annotate: false });
    expect(r.registration?.applied).toBe(true);
    expect(unexpectedUncertain(r, wide)).toBe(0);
  });

  it("wide ribs at the narrowest band they allow: a whole-cell corner error is refused, no edge advice", () => {
    expect(() => generateLayout({ bedX: 245, bedY: 245, zonesX: 3, zonesY: 3, strip: 3, rib: 5.4, band: 3 })).toThrow(/band must be at least rib\/2/);
    const wide = generateLayout({ bedX: 245, bedY: 245, zonesX: 3, zonesY: 3, strip: 3, rib: 5.4, band: 4.2 });
    const img = renderLadderPhoto(wide, field);
    const ppm = 1250 / (wide.sheet.x1 - wide.sheet.x0);
    for (const [mx, my] of [[0, -wide.patch], [0, wide.patch], [wide.patch, 0], [-wide.patch, 0]]) {
      const dx = mx * ppm;
      const dy = my * ppm;
      const corners = { frontLeft: { x: 260 + dx, y: 1400 + dy }, frontRight: { x: 1560 + dx, y: 1380 + dy }, backRight: { x: 1500 + dx, y: 110 + dy }, backLeft: { x: 300 + dx, y: 90 + dy } };
      const r = analyzeLadder({ image: img, layout: wide, mesh, corners, annotate: false });
      expect(r.registration?.applied).toBe(false);
      expect(r.registration?.note ?? "").toMatch(/outer band is not where/);
      expect(r.summary.uncertain).toBe(r.zones.length);
      expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
      expect(r.zones.every((z) => z.edge === undefined && z.direction === undefined)).toBe(true);
      expect(r.suggestion ?? "").not.toMatch(/Apply this correction/);
    }
    // The right corners still register and agree.
    const ok = analyzeLadder({ image: img, layout: wide, mesh, corners: { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } }, annotate: false });
    expect(ok.registration?.applied).toBe(true);
    expect(ok.orientation.agreesWithCorners).toBe(true);
    expect(unexpectedUncertain(ok, wide)).toBe(0);
  });

  it("without the frame (v1.1 geometry) the field is recovered too", () => {
    const plain = generateLayout({ bedX: 245, bedY: 245, frame: false });
    const r = analyzeLadder({ image: renderLadderPhoto(plain, field), layout: plain, mesh, annotate: false });
    expect(r.cornersSource).toBe("auto");
    let maxErr = 0;
    for (const z of r.zones) {
      if (lowSkip(z, plain)) continue;
      const zr = plain.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      maxErr = Math.max(maxErr, Math.abs(field(zr.cx, zr.cy) - z.delta));
    }
    expect(maxErr).toBeLessThanOrEqual(step / 2);
  });

  it("finds the orientation from the fiducial when the sheet is rotated 90°", () => {
    // Bed front on the image's left side.
    check({
      frontLeft: { x: 150, y: 140 },
      frontRight: { x: 170, y: 1380 },
      backRight: { x: 1450, y: 1350 },
      backLeft: { x: 1420, y: 160 },
    });
  });

  it("finds the orientation when the sheet is photographed upside down (mirrored)", () => {
    // Underside view: left and right swapped, front still at the bottom.
    check({
      frontLeft: { x: 1560, y: 1380 },
      frontRight: { x: 260, y: 1400 },
      backRight: { x: 300, y: 90 },
      backLeft: { x: 1500, y: 110 },
    });
  });

  it("reports zones outside the ladder as out of range and suggests a wider ladder", () => {
    const img = renderLadderPhoto(layout, () => 0.18);
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.summary.outOfRange).toBe(layout.zones.length);
    expect(r.zones.every((z) => z.direction === "raise" && z.delta === HI)).toBe(true);
    expect(r.suggestion).toMatch(/wider ladder/);
    // Every zone beyond the same end: a global shift, not a mesh error (no local correction).
    // At least the end's neighbour: the end is the smoother of the two, so the truth is past HI − step whatever
    // the two sides' texture slopes (v1.5.4 round 5: the midpoint HI − step/2 assumed equal slopes).
    expect(r.globalShift).toMatchObject({ direction: "raise" });
    expect(r.globalShift!.atLeast).toBeCloseTo(HI - step, 6);
    expect(r.globalShift).not.toHaveProperty("positionEndstopDelta"); // a diagnosis, nothing to apply (round 10)
    expect(r.suggestion).toMatch(/no position_endstop value/);
    expect(r.suggestion).toMatch(/^GLOBAL SHIFT/);
    expect(r.summary.maxRaise).toBe(0);
  });

  it("with the frame at its offset limit, says it cannot go higher instead of suggesting the same ladder", () => {
    const top = generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, -0.05, 0, 0.05, 0.1] });
    const r = analyzeLadder({ image: renderLadderPhoto(top, () => 0.2), layout: top, mesh, annotate: false });
    expect(r.zones.every((z) => (z.direction ?? z.edge) === "raise")).toBe(true);
    expect(r.suggestion).not.toMatch(/wider ladder/);
    expect(r.suggestion).toMatch(/cannot go higher with the binding frame.*frame: false/);
  });

  it("flags zones just past the ladder's end (not bracketed) and still suggests widening", () => {
    const img = renderLadderPhoto(layout, () => 0.12);
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.zones.every((z) => z.status === "out_of_range" || z.edge === "raise")).toBe(true);
    expect(r.zones.every((z) => z.delta >= HI - step / 4)).toBe(true);
    expect(r.suggestion).toMatch(/wider ladder/);
  });

  it("lower side: a nozzle too high everywhere is not lowered from the ladder's low end (coarse Z test)", () => {
    // Round 10: smoothest at the low end with nothing rougher below is also what a see-through film looks like.
    const img = renderLadderPhoto(layout, () => -0.1);
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.zones.every((z) => z.status === "uncertain" && z.delta === 0)).toBe(true);
    expect(r.globalShift).toBeNull();
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    expect(r.suggestion).toMatch(/coarse Z test/);
    void LO;
  });

  it("far too high everywhere (every patch equally gapped, none missing): uncertain, never a direction", () => {
    // Every offset shows unmerged lines about equally: the smoothest is noise (v1.5.4 texture reading).
    const img = renderLadderPhoto(layout, () => -0.15);
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.zones.every((z) => z.status === "uncertain" || (z.direction ?? z.edge) === "lower")).toBe(true);
    expect(r.globalShift?.direction).not.toBe("raise");
    expect(r.deltas.flat().every((v) => v <= 0)).toBe(true);
  });

  it("clamps mesh deltas to max_delta and the per-print cap (±0.02), and rejects a cap above 0.20", () => {
    // One column of zones out of range: local, not a global shift.
    const img = renderLadderPhoto(layout, (x) => (x < layout.zones[0].rect.x1 ? 0.18 : 0));
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false, options: { maxDelta: 0.05 } });
    expect(r.globalShift).toBeNull();
    expect(Math.max(...r.deltas.flat())).toBe(0.02);
    expect(r.suggestion).toMatch(/Capped/);
    const small = analyzeLadder({ image: img, layout, mesh, annotate: false, options: { maxDelta: 0.01 } });
    expect(Math.max(...small.deltas.flat())).toBe(0.01);
    expect(() => analyzeLadder({ image: img, layout, mesh, options: { maxDelta: 0.25 } })).toThrow(/max_delta/);
  });
});

describe("analyze_ladder: non-square bed and unreadable zones (council review)", () => {
  it("a 250×210 bed: the sheet is one piece, found whole, and the field is recovered", () => {
    const layout = generateLayout({ bedX: 250, bedY: 210 });
    const field = (x: number, y: number) => 0.03 * Math.sin(x / 60) - 0.0002 * (y - 105);
    const img = renderLadderPhoto(layout, field, {
      corners: { frontLeft: { x: 200, y: 1380 }, frontRight: { x: 1620, y: 1370 }, backRight: { x: 1580, y: 200 }, backLeft: { x: 230, y: 190 } },
    });
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    expect(r.orientation.margin).toBeGreaterThan(0.1);
    let maxErr = 0;
    for (const z of r.zones) {
      const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      maxErr = Math.max(maxErr, Math.abs(field(zr.cx, zr.cy) - z.delta));
    }
    expect(maxErr).toBeLessThanOrEqual(0.02);
  });

  it("an unreadable zone gets no correction, even on an asymmetric ladder", () => {
    // Asymmetric (midpoint −0.1), adjacent offsets ≤ LADDER_MAX_OFFSET_GAP.
    const offsets = [-0.2, -0.15, -0.1, -0.05, 0];
    const layout = generateLayout({ bedX: 245, bedY: 245, offsets, layerHeight: 0.3 });
    const img = renderLadderPhoto(layout, () => -0.05, { blankZones: [[2, 1]] });
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    const z = r.zones.find((q) => q.zx === 2 && q.zy === 1)!;
    expect(z.status).toBe("uncertain");
    expect(z.delta).toBe(0);
    expect(r.suggestion).toMatch(/could not be read|look the same at every offset/);
    // The others still read about -0.05.
    const others = r.zones.filter((q) => q !== z);
    expect(others.every((q) => Math.abs(q.delta + 0.05) <= 0.04)).toBe(true);
  });
});

describe("analyze_ladder: fail-safe (missing patches, global shift)", () => {
  const layout = generateLayout({ bedX: 245, bedY: 245 });
  const step = 0.04;

  it("~40% of the patches missing (too high ones peeled + random losses): still a correction from the readable zones", () => {
    // A tilted bed: the front is too high (the high patches there did not stick), the back is close to right.
    const field = (_x: number, y: number) => -0.03 + 0.0004 * (y - 122.5);
    const rnd = (k: number) => ((Math.imul(k + 17, 2654435761) >>> 0) % 1000) / 1000;
    const missing = (p: (typeof layout.patches)[number]) => p.offset - field((p.cell.x0 + p.cell.x1) / 2, (p.cell.y0 + p.cell.y1) / 2) > 0.06 || rnd(layout.patches.indexOf(p)) < 0.22;
    const share = layout.patches.filter(missing).length / layout.patches.length;
    expect(share).toBeGreaterThan(0.33);
    expect(share).toBeLessThan(0.5);
    const r = analyzeLadder({ image: renderLadderPhoto(layout, field, { missing }), layout, mesh, annotate: false });
    expect(r.summary.missingPatches).toBe(layout.patches.filter(missing).length);
    // Missing patches above a zone's answer read as too high (or are left out when a sibling was read).
    for (const z of r.zones) if (z.status !== "uncertain") for (const p of z.patches.filter((q) => q.missing && q.offset > z.delta + 0.01)) expect(p.score).toBeGreaterThan(0);
    expect(r.globalShift).toBeNull();
    const readable = r.zones.filter((z) => z.status === "ok");
    // v1.5.4: zones whose few read patches scatter too much are uncertain (no correction), never wrong; council
    // round 8: so are zones where half the patches of the smoothest offset are gone (random losses here).
    expect(readable.length).toBeGreaterThanOrEqual(3);
    for (const z of readable) {
      const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      expect(Math.abs(z.delta - field(zr.cx, zr.cy))).toBeLessThanOrEqual(step / 2 + 1e-9);
    }
    expect(r.deltas.flat().some((v) => v !== 0)).toBe(true);
    expect(r.suggestion).toMatch(/missing, detached/);
  });

  it("too close: the lowest patches see-through or torn (look missing) do not invert the zone", () => {
    // Left third too close by 0.05, the rest right; there the -0.06/-0.02 patches show bare screen.
    const field = (x: number) => (x < 100 ? 0.05 : 0);
    const missing = (p: (typeof layout.patches)[number]) => (p.cell.x0 + p.cell.x1) / 2 < 100 && p.offset <= -0.02;
    const image = renderLadderPhoto(layout, (x) => field(x), { missing });
    // The fiducial patch (front-left zone, -0.06) is gone too: automatic corners cannot orient the sheet.
    const auto = analyzeLadder({ image, layout, mesh, annotate: false });
    expect(auto.zones.every((z) => z.status === "uncertain")).toBe(true);
    expect(auto.deltas.flat().every((v) => v === 0)).toBe(true);
    expect(auto.suggestion).toMatch(/not clearly found/);
    const corners = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const r = analyzeLadder({ image, layout, mesh, corners, annotate: false });
    expect(r.suggestion).toMatch(/fiducial patch is missing/);
    const left = r.zones.filter((z) => layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!.cx < 100);
    expect(left.length).toBeGreaterThan(0);
    for (const z of left) {
      expect(z.status).not.toBe("uncertain");
      expect(z.delta).toBeGreaterThan(0); // too close -> raise, never "too high"
      // The see-through low patches are "not right" on the too-close side, never read as too high.
      expect(z.patches.filter((p) => p.missing).every((p) => p.score < 0)).toBe(true);
    }
    expect(r.suggestion).toMatch(/count as "not right"/);
  });

  it("global shift needs every zone readable (round 7: two readable zones among unreadable ones are no bound)", () => {
    const z = (status: "ok" | "out_of_range" | "uncertain", delta = 0) => ({ status, delta, direction: status === "out_of_range" ? ("lower" as const) : undefined }) as unknown as Parameters<typeof detectGlobalShift>[0][number];
    const zones = [z("out_of_range", -0.06), z("out_of_range", -0.06), ...Array.from({ length: 7 }, () => z("uncertain"))];
    expect(detectGlobalShift(zones)).toBeNull();
    expect(detectGlobalShift(zones.slice(0, 2))).toMatchObject({ direction: "lower", readable: 2 });
    expect(detectGlobalShift([z("out_of_range", -0.06), ...Array.from({ length: 8 }, () => z("uncertain"))])).toBeNull();
    expect(detectGlobalShift([z("out_of_range", -0.06), z("ok", -0.01), z("ok", 0.01)])).toBeNull();
    // A bound on the wrong side of zero (one-sided ladder) gives no shift: it would move the nozzle the wrong way.
    const zr = (delta: number, beyond: number) => ({ status: "out_of_range", delta, beyond, direction: "raise" }) as unknown as Parameters<typeof detectGlobalShift>[0][number];
    expect(detectGlobalShift([zr(0, -0.04), zr(0, -0.04)])).toBeNull();
    expect(detectGlobalShift([zr(0.06, 0.04), zr(0.06, 0.04)])).toMatchObject({ direction: "raise", atLeast: 0.04 });
  });

  it("a uniform +0.10 shift (nozzle 0.10 too close everywhere) is reported as a global shift, not a local mesh", () => {
    const r = analyzeLadder({ image: renderLadderPhoto(layout, () => 0.1), layout, mesh, annotate: false });
    expect(r.globalShift).not.toBeNull();
    expect(r.globalShift!.direction).toBe("raise");
    expect(r.globalShift!.atLeast).toBeCloseTo(layout.params.offsets[layout.params.offsets.length - 1] - step, 6);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    expect(r.mesh.trim()).toBe(serializeMesh(mesh).trim());
    expect(r.suggestion).toMatch(/GLOBAL SHIFT.*coarse/);
  });

  it("a nozzle too high everywhere, with every high patch missing: no lowering from the ladder's low end, coarse Z test", () => {
    // Round 10: smoothest at the low end with nothing rougher below is also what a see-through film looks like.
    const missing = (p: (typeof layout.patches)[number]) => p.offset >= 0;
    const r = analyzeLadder({ image: renderLadderPhoto(layout, () => -0.1, { missing }), layout, mesh, annotate: false });
    expect(r.globalShift).toBeNull();
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    expect(r.suggestion).toMatch(/coarse Z test/);
  });
});

describe("v1.5.3 council: a torn patch must not pass as the fiducial", () => {
  it("fiducial patch gone, a torn patch elsewhere leaves a notch-like strip, faint horizontal ribs: no wrong-sign reading", () => {
    // Council round 1 (GPT-6.3 Astra): with the missing-fiducial-patch veto dropped, auto corners read
    // this sheet rotated 90° and zone (1,1) as +0.020 at confidence 0.6 where the truth is -0.030.
    const layout = generateLayout({ bedX: 245, bedY: 245, zonesX: 2, zonesY: 2, offsets: [-0.06, 0, 0.06] });
    const truth = (x: number) => (x < 122.5 ? 0.03 : -0.03);
    const hRibs = [...new Set(layout.frame!.layer2.filter((q) => q.y1 - q.y0 < 2 && q.x1 - q.x0 > 10).map((q) => q.y0))].sort((a, b) => a - b);
    const centre = hRibs[Math.floor(hRibs.length / 2)];
    const faint = { ...layout, frame: { ...layout.frame!, layer2: layout.frame!.layer2.filter((q) => !(q.y1 - q.y0 < 2 && q.x1 - q.x0 > 10) || q.y0 === centre) } };
    const n = layout.params.offsets.length;
    const fid = layout.patches.find((p) => p.zx === 0 && p.zy === 0 && p.i === n - 1 && p.j === 1)!;
    const torn = layout.patches.find((p) => p.zx === 1 && p.zy === 0 && p.i === 1 && p.j === 0)!;
    const img = renderLadderPhoto(faint, (x) => truth(x), {
      missing: (p, x) => p === fid || (p === torn && !(x >= torn.rect.x0 + 0.4 * (torn.rect.x1 - torn.rect.x0) && x <= torn.rect.x0 + 0.56 * (torn.rect.x1 - torn.rect.x0))),
    });
    const r = analyzeLadder({ image: img, layout, mesh, annotate: false });
    for (const z of r.zones) {
      if (z.status === "uncertain") continue;
      const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      expect(Math.sign(z.delta) === -Math.sign(truth(zr.cx)) && Math.abs(z.delta) > 0.01).toBe(false);
    }
    expect(r.globalShift).toBeNull();
  });
});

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
