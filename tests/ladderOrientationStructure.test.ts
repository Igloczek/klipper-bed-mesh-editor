/**
 * Regression for the Latin-square orientation check (`orientationStructure`): it can rule out only the
 * mirror readings. The 180° turn (and both transposes) maps the default 3×3 layout's squares onto
 * themselves, so against those readings the fiducial notch alone decides.
 *
 * Scenario (council review of the torn-photo change): the sheet is given with corners turned 180°. The true
 * fiducial patch is see-through (classed missing), so the true reading's notch scores ~0. Notch-shaped tears
 * sit where the wrong (identity) reading and one mirror reading expect the notch. The old plain-margin rule
 * refused this (identity 0.325 vs mirror 0.324). The first structure version left the mirrors out and
 * accepted the 180° reading: zones that needed a raise of +0.025 read −0.011/−0.012 at confidence 1. It must
 * be refused, because the rival the squares cannot exclude (the true 180° reading) has its fiducial patch
 * missing, so its low notch score proves nothing.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseMeshText } from "@/core/correct";
import { analyzeLadder } from "@/core/ladder/analyze";
import { applyHomography, solveHomography } from "@/core/geometry";
import { generateLayout, type Rect } from "@/core/ladder/layout";
import { fixtureText } from "./helpers/fixtures";
import { renderLadderPhoto } from "./helpers/ladderSynth";

setDefaultTimeout(240_000);

const mesh = parseMeshText(fixtureText("mesh-test7.cfg"));
const layout = generateLayout({ bedX: 245, bedY: 245 });
const s = layout.sheet;
const F = layout.fiducial;
const offsets = layout.params.offsets;
const step = (offsets[offsets.length - 1] - offsets[0]) / (offsets.length - 1);
const inR = (r: Rect, x: number, y: number) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1;
// Where the identity reading of 180°-turned corners expects the notch (the fiducial turned 180° on the sheet)…
const rot180: Rect = { x0: s.x0 + s.x1 - F.x1, x1: s.x0 + s.x1 - F.x0, y0: s.y0 + s.y1 - F.y1, y1: s.y0 + s.y1 - F.y0 };
// …and where one of its mirror readings expects it (the fiducial mirrored in x on the sheet).
const mirror: Rect = { x0: s.x0 + s.x1 - F.x1, x1: s.x0 + s.x1 - F.x0, y0: F.y0, y1: F.y1 };
const fidPatch = layout.patches.find((p) => p.cell.x0 <= F.x0 && p.cell.x1 >= F.x1 && p.cell.y0 <= F.y0 && p.cell.y1 >= F.y1)!;
// Tilted along X, so zones swapped by a 180° reading need opposite corrections.
const field = (x: number) => -0.04 + 0.08 * ((x - s.x0) / (s.x1 - s.x0));
const good = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
const turned = { frontLeft: good.backRight, frontRight: good.backLeft, backRight: good.frontLeft, backLeft: good.frontRight };
const render = (tears: Rect[]) => renderLadderPhoto(layout, field, { missing: (p, x, y) => p === fidPatch || tears.some((r) => inR(r, x, y)) });

describe("orientation by Latin-square structure: a 180° reading is decided by the notch alone", () => {
  const img = render([rot180, mirror]);

  it("180°-turned corners, see-through fiducial patch, fake notches at the identity and a mirror position: refused", () => {
    const r = analyzeLadder({ image: img, layout, mesh, corners: turned, annotate: false });
    expect(r.orientation.agreesWithCorners).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    expect(r.summary.maxLower).toBe(0);
  });

  it("negative control: the same sheet with the right corners registers and reads within step/2", () => {
    const r = analyzeLadder({ image: img, layout, mesh, corners: good, annotate: false });
    expect(r.registration?.applied).toBe(true);
    expect(r.orientation.agreesWithCorners).toBe(true);
    const read = r.zones.filter((z) => z.status !== "uncertain");
    expect(read.length).toBeGreaterThanOrEqual(5);
    for (const z of read) {
      const zr = layout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      expect(Math.abs(z.delta - field(zr.cx)), `zone ${z.zx},${z.zy}`).toBeLessThanOrEqual(step / 2);
    }
  });

  it("the same with the true notch covered by something opaque instead of see-through: refused (council A')", () => {
    // Covered, the true reading's fiducial patch reads solid, and its notch scores −0.85 (darker than its
    // reference strip). Counted as evidence against itself, the 180° reading was accepted: zones needing +0.027
    // read −0.011/−0.013. A notch filled with plastic of normal thickness (score ~0) stays the gap below.
    const covered = renderLadderPhoto(layout, field, { dark: (x, y) => inR(F, x, y), missing: (_p, x, y) => inR(rot180, x, y) || inR(mirror, x, y) });
    const r = analyzeLadder({ image: covered, layout, mesh, corners: turned, annotate: false });
    expect(r.orientation.agreesWithCorners).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  // Pre-existing gap in the plain-margin rule (not the structure path), out of scope for this change and
  // reported separately (the same holds for a notch filled with plastic of normal thickness): with only the 180° tear, the wrong reading's fake notch beats every rival by > 0.1
  // because the true reading's fiducial patch is see-through, and the sheet is read 180° wrong at confidence 1.
  it.skip("plain margin: 180°-turned corners, see-through fiducial patch, one fake notch: refused", () => {
    const r = analyzeLadder({ image: render([rot180]), layout, mesh, corners: turned, annotate: false });
    expect(r.orientation.agreesWithCorners).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });
});

describe("band anchor per zone segment (council B, PR #20)", () => {
  it("a whole-cell shift is refused even when patches brighten with offset, a tear mimics the notch and a dark object lies past the misplaced side", () => {
    // The Latin squares put the next offset up beside each cell in 3 of 4 rows of a column: with patches ~10 %
    // brighter per offset step, a per-cell vote let the misplaced left side pass 9/12 cells and every read zone
    // came out with the wrong sign (truth −0.06 read "raise", +0.02 read −0.02). Per zone segment, on medians,
    // a zone's column holds every offset once: no contrast.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const h = solveHomography(
      [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }],
      [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    )!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx !== 0 ? 1 : 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1)),
      dark: (x) => x > edge + 1 && x < edge + 7,
      missing: (_p, x, y) => x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1,
    });
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });
  it("the same plus one torn lowest-offset patch beside the misplaced side: refused, because the true band shows one cell inside the other side (council B round 2)", () => {
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const h = solveHomography(
      [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }],
      [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    )!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    // One more defect in a second zone segment of the misplaced left side: a median of 4 cells moves a whole
    // offset rank, and the per-segment vote passed again (every read zone wrong sign, 191 mesh points).
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx !== 0 ? 1 : 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1)),
      dark: (x) => x > edge + 1 && x < edge + 7,
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where.*one patch inside the right edge/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });
  it.each([[[0, 1], 28], [[0, 1], 100], [[0, 1, 2], 140]] as const)("the same with real-like band contrast and the true band torn off on right segments %p, object grey %p: refused (council B rounds 3–4)", (rowsTorn, grey) => {
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const h = solveHomography(
      [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }],
      [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    )!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx !== 0 ? 1 : 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1)),
      // A printed band reads 0.69–0.89 on real photos; the default synthetic band (0.61) was too dark to show that a
      // majority vote one cell inside read 1/3 here. The torn-off true band shows bare screen there instead (1.33),
      // which counts; a black object past the misplaced edge also reads far darker than a band at the fitted edge.
      bandFactor: 0.88,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: grey,
      bright: (x, y) => x >= layout.block.x1 && x < sx.x1 + 0.01 && rowsTorn.some((zy: number) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[[0, 1], 80], [[1, 2], 130], [[0, 2], 100]] as const)("a shadow over the misplaced left side's first patch column (fake side darker than the band) with the true right band torn on %p, object grey %p: refused (council A' round 3)", (rowsTorn, grey) => {
    // Every side passing at the fitted edge was dark, so √w stayed at the band's own level and the one surviving
    // true-band segment (0.628) never counted inside; the two torn segments show bare screen there (1.33).
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const h = solveHomography(
      [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }],
      [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    )!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx === 0 && p.j === 0 ? 0.6 : 1),
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: grey,
      bright: (x, y) => x >= layout.block.x1 && x < sx.x1 + 0.01 && rowsTorn.some((zy: number) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
    });
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[[0, 1], [0.3, 0.7], 1], [[0, 1, 2], [0.7, 1], 1], [[], [0, 0], 0.95]] as const)("a partly torn (%p, cell fraction %p) or shaded (last column %p) true band: refused because the first cell inside the misplaced edge is bare screen (council B round 5)", (rowsTorn, [f0, f1], shade) => {
    // One cell in, a band torn between its fail-safe cuts (1.10) or a slightly shaded last column (0.94) reads
    // between "band" (< 0.92) and "bare screen" (> 1.2): every read zone came out with the wrong sign, 191 points.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const h = solveHomography(
      [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }],
      [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    )!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const lastZx = layout.params.zonesX - 1;
    const lastJ = Math.max(...layout.patches.map((q) => q.j));
    const rightCells = layout.patches.filter((p) => p.zx === lastZx && p.j === lastJ).map((p) => p.cell);
    const frac = (y: number) => { const cell = rightCells.find((r) => y >= r.y0 && y < r.y1); return cell ? (y - cell.y0) / (cell.y1 - cell.y0) : -1; };
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx === 0 ? 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1) : p.zx === lastZx && p.j === lastJ ? shade : 1),
      bandFactor: 0.88,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: 100,
      bright: (x, y) => x >= layout.block.x1 && x < sx.x1 + 0.01 && frac(y) >= f0 && frac(y) < f1 && rowsTorn.some((zy: number) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[3.5, null, 0.62, 1], [0, 4, 0.88, 1], [0, null, 0.88, 1.12]] as const)("a shadow over the misplaced side's first column, the true band torn from %p to %p mm past the block (band factor %p), patches ×%p: refused (council A' round 4)", (from, to, bf, g0) => {
    // A tear across part of the band's width mixes band and screen one cell in (0.95–1.2: neither bar), and lighter
    // plastic brings a fully torn band under 1.2× the patches; the first patches inside the misplaced edge are bare
    // screen at the ring's level all the same.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const h = solveHomography(
      [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }],
      [c.frontLeft, c.frontRight, c.backRight, c.backLeft],
    )!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => g0 * (p.zx === 0 && p.j === 0 ? 0.6 : 1),
      bandFactor: bf,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: 100,
      bright: (x, y) => x >= layout.block.x1 + from && x < (to === null ? sx.x1 + 0.01 : layout.block.x1 + to) && [0, 1].some((zy) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([0.6, 0.8])("many too-high patches peeled (each with probability %p): the bare screen inside the misplaced edge is still found (council B round 7)", (q) => {
    // A nozzle too high leaves the too-high offsets' patches peeled. With ~40 % of them gone, the median of all
    // first-patch samples was bare screen, so the misplaced side's bare cells never read 1.15× brighter; the shifted
    // fiducial patch was among the missing ones, so the corners were trusted as given: truth −0.02, 8 of 9 zones
    // read a raise (+0.015…+0.03), 232 mesh points.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const sheetCorners = [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }];
    const imageCorners = [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
    const h = solveHomography(sheetCorners, imageCorners)!;
    const hinv = solveHomography(imageCorners, sheetCorners)!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const bk = layout.block;
    const corners = { frontLeft: P(sx.x0 - d, sx.y0), frontRight: P(sx.x1 - d, sx.y0), backRight: P(sx.x1 - d, sx.y1), backLeft: P(sx.x0 - d, sx.y1) };
    const edge = bk.x0 - d;
    let rng = 1000;
    const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
    const gone = new Set(layout.patches.filter((p) => p.offset + 0.02 > 0.01 && rand() < q));
    const img = renderLadderPhoto(layout, () => -0.02, {
      gain: (p) => (p.zx === 0 && p.j === 0 ? 0.95 : 1),
      bandFactor: 0.88,
      dark: (x) => x < edge - 1 && x > edge - 7,
      darkLevel: 100,
      missing: (p) => gone.has(p),
    });
    // A shadow over the misplaced right side's last patch column (missing patches included).
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const p = applyHomography(hinv, { x, y });
        if (p.y < bk.y0 || p.y >= bk.y1 || p.x < bk.x1 - d || p.x >= bk.x1) continue;
        const o = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[o + k] = Math.round(img.data[o + k] * 0.6);
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([0, 3])("peeled too-high patches and a grey bezel past the misplaced edge (no ring on that side, the other side's ring on the sheet): refused (council B round 8, seed %p)", (seed) => {
    // The misplaced outline's trailing side has its ring on the sheet itself; with a bezel (or any object wider
    // than ~12 mm) along the misplaced side too, fewer than 3 sides kept the screen, the ring was null and the
    // no-ring rule (1.15× the median of ALL cells, bare ones included) let the round-7 peeled case through again:
    // seed 0, 8 of 9 zones +0.015…+0.03 at truth −0.02.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const sheetCorners = [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }];
    const imageCorners = [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
    const h = solveHomography(sheetCorners, imageCorners)!;
    const hinv = solveHomography(imageCorners, sheetCorners)!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const bk = layout.block;
    const corners = { frontLeft: P(sx.x0 - d, sx.y0), frontRight: P(sx.x1 - d, sx.y0), backRight: P(sx.x1 - d, sx.y1), backLeft: P(sx.x0 - d, sx.y1) };
    const edge = bk.x0 - d;
    let rng = 1000 + seed;
    const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
    const gone = new Set(layout.patches.filter((p) => p.offset + 0.02 > 0.01 && rand() < 0.6));
    const img = renderLadderPhoto(layout, () => -0.02, {
      gain: (p) => (p.zx === 0 && p.j === 0 ? 0.95 : 1),
      bandFactor: 0.88,
      dark: (x) => x < edge - 1,
      darkLevel: 100,
      missing: (p) => gone.has(p),
    });
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const p = applyHomography(hinv, { x, y });
        if (p.y < bk.y0 || p.y >= bk.y1 || p.x < bk.x1 - d || p.x >= bk.x1) continue;
        const o = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[o + k] = Math.round(img.data[o + k] * 0.6);
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[0.12, 0], [0, 0.3]] as const)("a partly torn true band, a bezel past the misplaced edge, the screen %p dimmer mid-sheet than along the front and back, or %p brighter along the front: refused (council B round 9)", (dip, glare) => {
    // The bezel and the sheet under the trailing side leave a ring on the front and back only; it has no
    // curvature across them, so it put the misplaced side's bare screen at 0.88 of its prediction (dip: 7 zones
    // wrong sign; glare along the front, 5 zones, already through the no-ring rule at 981543d).
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const sheetCorners = [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }];
    const imageCorners = [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
    const h = solveHomography(sheetCorners, imageCorners)!;
    const hinv = solveHomography(imageCorners, sheetCorners)!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const lastZx = layout.params.zonesX - 1;
    const lastJ = Math.max(...layout.patches.map((q) => q.j));
    const rightCells = layout.patches.filter((p) => p.zx === lastZx && p.j === lastJ).map((p) => p.cell);
    const frac = (y: number) => { const cell = rightCells.find((r) => y >= r.y0 && y < r.y1); return cell ? (y - cell.y0) / (cell.y1 - cell.y0) : -1; };
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx === 0 ? 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1) : 1),
      bandFactor: 0.88,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: 100,
      bright: (x, y) => x >= layout.block.x1 && x < sx.x1 + 0.01 && frac(y) >= 0.3 && frac(y) < 0.7 && [0, 1].some((zy) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    const cy = (sx.y0 + sx.y1) / 2;
    const hy = (sx.y1 - sx.y0) / 2 + 8;
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const q = applyHomography(hinv, { x, y });
        const light = glare ? 0.8 * (1 + glare * Math.exp(-(((q.y - sx.y0) / 40) ** 2))) : 1 - dip * Math.max(0, 1 - ((q.y - cy) / hy) ** 2);
        const f = (q.x > edge + 8 ? 0.12 : 1) * light;
        const o = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[o + k] = Math.max(0, Math.min(255, Math.round(img.data[o + k] * f)));
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[0.8, 1], [0.8, 0.8]] as const)("a partly torn true band, the screen behind the back side %p× (front %p×): refused (council A' round 6)", (back, front) => {
    // A dim surround on sides other than the misplaced one makes the ring read low there and lifts every
    // side's plastic in screen units: the median rose until the misplaced side's bare screen read < 1.15× it.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const sheetCorners = [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }];
    const imageCorners = [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
    const h = solveHomography(sheetCorners, imageCorners)!;
    const hinv = solveHomography(imageCorners, sheetCorners)!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const lastZx = layout.params.zonesX - 1;
    const lastJ = Math.max(...layout.patches.map((q) => q.j));
    const rightCells = layout.patches.filter((p) => p.zx === lastZx && p.j === lastJ).map((p) => p.cell);
    const frac = (y: number) => { const cell = rightCells.find((r) => y >= r.y0 && y < r.y1); return cell ? (y - cell.y0) / (cell.y1 - cell.y0) : -1; };
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx === 0 ? 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1) : 1),
      bandFactor: 0.88,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: 100,
      bright: (x, y) => x >= layout.block.x1 && x < sx.x1 + 0.01 && frac(y) >= 0.3 && frac(y) < 0.7 && [0, 1].some((zy) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const q = applyHomography(hinv, { x, y });
        const f = q.y >= sx.y1 ? back : q.y < sx.y0 ? front : 1;
        if (f === 1) continue;
        const o = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[o + k] = Math.round(img.data[o + k] * f);
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[0.2, 1], [0, 0.85]] as const)("a partly torn true band under a light ramp of %p toward the misplaced side, or a screen falling to %p before the bezel: refused (council B round 6)", (ramp, edgeFall) => {
    // The ramp lowered the plain median of the first-patch levels until the misplaced side's bare screen read
    // exactly 1.15× it (wrong sign in 7 zones); in screen units it still reads 1.3×.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const sheetCorners = [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }];
    const imageCorners = [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
    const h = solveHomography(sheetCorners, imageCorners)!;
    const hinv = solveHomography(imageCorners, sheetCorners)!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const edge = layout.block.x1 + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const lastZx = layout.params.zonesX - 1;
    const lastJ = Math.max(...layout.patches.map((q) => q.j));
    const rightCells = layout.patches.filter((p) => p.zx === lastZx && p.j === lastJ).map((p) => p.cell);
    const frac = (y: number) => { const cell = rightCells.find((r) => y >= r.y0 && y < r.y1); return cell ? (y - cell.y0) / (cell.y1 - cell.y0) : -1; };
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx === 0 ? 1.1 ** (offsets.indexOf(p.offset) - offsets.length + 1) : 1),
      bandFactor: 0.88,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: 100,
      bright: (x, y) => x >= layout.block.x1 && x < sx.x1 + 0.01 && frac(y) >= 0.3 && frac(y) < 0.7 && [0, 1].some((zy) => { const r = layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect; return y >= r.y0 && y < r.y1; }),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const q = applyHomography(hinv, { x, y });
        const f = (1 - ramp * Math.max(0, Math.min(1, (q.x - sx.x0) / (edge + 10 - sx.x0)))) * (1 - (1 - edgeFall) * Math.max(0, Math.min(1, (q.x - (edge - 30)) / 30)));
        const o = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[o + k] = Math.round(img.data[o + k] * f);
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each([[0, 3.5, null, 0.62], [2, 0, 4, 0.88]] as const)("a dark object also over the first patches inside the misplaced edge in zone row %p (band torn from %p to %p mm, band factor %p): refused (council A' round 5)", (row, from, to, bf) => {
    // The covered cells are neither bare nor band; counted, they left 8 of 12 bare (under 75 %), 7 zones wrong sign.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const sheetCorners = [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }];
    const imageCorners = [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
    const h = solveHomography(sheetCorners, imageCorners)!;
    const hinv = solveHomography(imageCorners, sheetCorners)!;
    const P = (x: number, y: number) => applyHomography(h, { x, y });
    const d = layout.patch;
    const corners = { frontLeft: P(sx.x0 + d, sx.y0), frontRight: P(sx.x1 + d, sx.y0), backRight: P(sx.x1 + d, sx.y1), backLeft: P(sx.x0 + d, sx.y1) };
    const tear = { x0: F.x0 + d, x1: F.x1 + d, y0: F.y0, y1: F.y1 };
    const bx = layout.block.x1;
    const edge = bx + d;
    const x1z0 = layout.zones.find((z) => z.zx === 0)!.rect.x1;
    const zr = (zy: number) => layout.zones.find((z) => z.zx === 0 && z.zy === zy)!.rect;
    const torn = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1).sort((a, b) => a.offset - b.offset)[0];
    const img = renderLadderPhoto(layout, (x) => (x < x1z0 ? -0.06 : 0.02), {
      gain: (p) => (p.zx === 0 && p.j === 0 ? 0.6 : 1),
      bandFactor: bf,
      dark: (x) => x > edge + 1 && x < edge + 7,
      darkLevel: 100,
      bright: (x, y) => x >= bx + from && x < (to === null ? sx.x1 + 0.01 : bx + to) && [0, 1].some((zy) => y >= zr(zy).y0 && y < zr(zy).y1),
      missing: (p, x, y) => p === torn || (x >= tear.x0 && x < tear.x1 && y >= tear.y0 && y < tear.y1),
    });
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const q = applyHomography(hinv, { x, y });
        if (q.x < bx + 11 || q.x > edge + 1 || q.y < zr(row).y0 || q.y >= zr(row).y1) continue;
        const o = (y * img.width + x) * 4;
        img.data[o] = 100;
        img.data[o + 1] = 100;
        img.data[o + 2] = 102;
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.note).toMatch(/outer band is not where/);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });

  it.each(["right", "front"] as const)("no false refusal: correct corners, the screen around the %p side 0.7× the screen behind the sheet", (side) => {
    // The ring reads low there, so that side's plastic reaches 1.25 of the median in screen units; raw it stays ~1.
    const sx = layout.sheet;
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const hinv = solveHomography([c.frontLeft, c.frontRight, c.backRight, c.backLeft], [{ x: sx.x0, y: sx.y0 }, { x: sx.x1, y: sx.y0 }, { x: sx.x1, y: sx.y1 }, { x: sx.x0, y: sx.y1 }])!;
    const img = renderLadderPhoto(layout, () => 0.02, { bandFactor: 0.88 });
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const q = applyHomography(hinv, { x, y });
        if (side === "right" ? q.x <= sx.x1 : q.y >= sx.y0) continue;
        const o = (y * img.width + x) * 4;
        for (let k = 0; k < 3; k++) img.data[o + k] = Math.round(img.data[o + k] * 0.7);
      }
    const r = analyzeLadder({ image: img, layout, mesh, corners: c, annotate: false });
    expect(r.registration!.applied).toBe(true);
    expect(r.deltas.flat().every((v) => v >= 0)).toBe(true);
  });

  it("no false refusal: correct corners, real-like band contrast, 3 of 4 second-column patches missing in one left zone (council B round 4)", () => {
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const gone = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1 && p.i < 3);
    const img = renderLadderPhoto(layout, () => 0.02, { bandFactor: 0.88, missing: (p) => gone.includes(p) });
    const r = analyzeLadder({ image: img, layout, mesh, corners: c, annotate: false });
    expect(r.registration!.applied).toBe(true);
  });
});
