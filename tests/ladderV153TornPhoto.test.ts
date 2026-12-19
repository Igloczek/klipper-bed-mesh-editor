/**
 * Real v1.5.3 ladder (same layout as ladder-v153-layout.json), printed 2026-12-19 with the nozzle still too
 * close: backlit on a white monitor, the front edge torn (two front patches crumpled over the front band, part
 * of the band gone, front-right patches torn in half), and the fiducial patch a see-through film around a
 * clean notch. v1.5.4 refused it whole (9/9 uncertain): the band check averaged each side, so the torn front
 * side failed it, and the notch (0.19) did not clearly beat a front-right patch torn in half that looks like
 * a notch in the MIRRORED reading (0.14). Cropped above the monitor's bezel, downscaled 2× (5.5 px/mm on the
 * sheet), re-encoded without EXIF.
 *
 * Expected (texture reading; the owner's evidence agrees: ridged first layer after this mesh, extruder skip
 * clicks at +0.06 in every zone): the readable zones are too close beyond the ladder's high end (+0.06); the
 * rest are refused by the existing safety rules (flat zones, see-through films at the low end, the torn
 * zone), so no correction is returned and the coarse Z test is advised.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { analyzeLadder, formatZoneGrid } from "@/core/ladder/analyze";
import { validateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(240_000);

const layout = validateLayout(JSON.parse(fixtureText("ladder-v153-layout.json")));
const n = 16;
const mesh = { name: "default", points: Array.from({ length: n }, () => Array(n).fill(0)), minX: 14, minY: 14, maxX: 231, maxY: 231, xCount: n, yCount: n } as never;
const photo = fixtureImage("ladder-v153-torn-backlit.jpg");

describe("real v1.5.3 ladder photo with a torn front edge and a see-through fiducial patch", () => {
  const r = analyzeLadder({ image: photo, layout, mesh, annotate: false });
  const grid = formatZoneGrid(layout, r.zones);

  it("auto corners: the lattice registers despite the torn front band, and the orientation is found", () => {
    expect(r.cornersSource).toBe("auto");
    expect(r.registration!.applied, r.registration!.note ?? "").toBe(true);
    expect(r.registration!.found).toBeGreaterThanOrEqual(250);
    expect(r.orientation.agreesWithCorners).toBe(true);
    // The notch alone is not clear (a torn patch mimics it when mirrored); the Latin squares exclude the mirrors.
    expect(r.orientation.byStructure).toBe(4);
  });

  it("readable zones read too close beyond the high end; nothing lowered; mesh unchanged, coarse Z test advised", () => {
    const read = r.zones.filter((z) => z.status !== "uncertain");
    expect(read.length, grid).toBeGreaterThanOrEqual(2);
    for (const z of read) {
      expect(z.status, grid).toBe("out_of_range");
      expect(z.direction, grid).toBe("raise");
    }
    expect(r.summary.maxLower).toBe(0);
    expect(r.globalShift?.direction).not.toBe("lower");
    // Not every zone readable: no global shift, no partial correction (council round 8 rule).
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    expect(r.suggestion).toMatch(/too CLOSE everywhere/);
    expect(r.suggestion).toMatch(/coarse Z test/);
  });

  it("mirrored or whole-cell-shifted corners are still refused", () => {
    const c = r.corners;
    const mirrored = { backLeft: c.backRight, backRight: c.backLeft, frontRight: c.frontLeft, frontLeft: c.frontRight };
    const m = analyzeLadder({ image: photo, layout, mesh, corners: mirrored, annotate: false });
    expect(m.orientation.agreesWithCorners).toBe(false);
    expect(m.summary.uncertain).toBe(m.zones.length);
    // The corners translated a whole cell toward the back of the sheet.
    const k = layout.patch / (layout.sheet.y1 - layout.sheet.y0);
    const t = { x: (c.backLeft.x - c.frontLeft.x) * k, y: (c.backLeft.y - c.frontLeft.y) * k };
    const tr = (p: { x: number; y: number }) => ({ x: p.x + t.x, y: p.y + t.y });
    const s = analyzeLadder({ image: photo, layout, mesh, corners: { backLeft: tr(c.backLeft), backRight: tr(c.backRight), frontRight: tr(c.frontRight), frontLeft: tr(c.frontLeft) }, annotate: false });
    expect(s.registration!.applied).toBe(false);
    expect(s.summary.uncertain).toBe(s.zones.length);
    expect(s.deltas.flat().every((v) => v === 0)).toBe(true);
  });
});
