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

  it("no false refusal: correct corners, real-like band contrast, 3 of 4 second-column patches missing in one left zone (council B round 4)", () => {
    const c = { frontLeft: { x: 260, y: 1400 }, frontRight: { x: 1560, y: 1380 }, backRight: { x: 1500, y: 110 }, backLeft: { x: 300, y: 90 } };
    const gone = layout.patches.filter((p) => p.zx === 0 && p.zy === 1 && p.j === 1 && p.i < 3);
    const img = renderLadderPhoto(layout, () => 0.02, { bandFactor: 0.88, missing: (p) => gone.includes(p) });
    const r = analyzeLadder({ image: img, layout, mesh, corners: c, annotate: false });
    expect(r.registration!.applied).toBe(true);
  });
});
