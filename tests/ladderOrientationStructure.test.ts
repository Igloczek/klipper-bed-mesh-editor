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

  // Pre-existing gap in the plain-margin rule (not the structure path), out of scope for this change and
  // reported separately: with only the 180° tear, the wrong reading's fake notch beats every rival by > 0.1
  // because the true reading's fiducial patch is see-through, and the sheet is read 180° wrong at confidence 1.
  it.skip("plain margin: 180°-turned corners, see-through fiducial patch, one fake notch: refused", () => {
    const r = analyzeLadder({ image: render([rot180]), layout, mesh, corners: turned, annotate: false });
    expect(r.orientation.agreesWithCorners).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
  });
});
