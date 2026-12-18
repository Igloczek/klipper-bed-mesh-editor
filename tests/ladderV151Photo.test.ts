/**
 * Real v1.5.1 ladder (3×3 zones of 4×4, offsets ±0.02/±0.06, cut band), completed and flat, backlit
 * but also lit from the front: the horizontal ribs catch the light on their top edge, so only 30 of
 * their 132 seams show a dark line (130 of 132 vertical ones do): 160 of 264 ribs found, below the
 * 85% per axis that registration needs. The grid sits on the patches and the fiducial is found. Per-patch
 * reading (orchestrator): ±0.02 smooth everywhere, +0.06 too high in 11 of 36, −0.06 smooth or
 * slightly close: the mesh is within ~±0.02, so the expected answer is no correction.
 * Cropped above the monitor's bezel branding.
 *
 * v1.5.4 texture reading (the smoothest offset is right): no zone smoother at the low end, most smoothest
 * at +0.02…+0.06, so it reads "slightly close" as a raise of at most +0.04 (the v1.5.3 print of the same
 * printer, tests/ladderV153Photo.test.ts, reads +0.04…+0.06 the same way); never a lowering below −0.01,
 * never out of range, no global shift. The v1.0 brightness scorer read this photo as ~0.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { analyzeLadder, NO_RIBS_CONFIDENCE } from "@/core/ladder/analyze";
import { validateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(240_000);

const layout = validateLayout(JSON.parse(fixtureText("ladder-v151-layout.json")));
const n = 16;
const mesh = { name: "default", points: Array.from({ length: n }, () => Array(n).fill(0)), minX: 14, minY: 14, maxX: 231, maxY: 231, xCount: n, yCount: n } as never;
const photo = fixtureImage("ladder-v151-backlit.jpg");

describe("real v1.5.1 ladder photo with faint horizontal ribs", () => {
  it("auto corners: the ribs found sit on the grid, so the patches are read from the corners; at most a small raise, no global shift", () => {
    const r = analyzeLadder({ image: photo, layout, mesh, annotate: false });
    expect(r.cornersSource).toBe("auto");
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.ribsOnGrid).toBe(true);
    expect(r.registration!.found).toBeGreaterThan(150);
    expect(r.orientation.agreesWithCorners).toBe(true);
    expect(r.globalShift).toBeNull();
    expect(r.summary.outOfRange).toBe(0);
    for (const z of r.zones) {
      expect(z.delta).toBeGreaterThanOrEqual(-0.01);
      expect(z.delta).toBeLessThanOrEqual(0.04);
      expect(z.confidence).toBeLessThanOrEqual(NO_RIBS_CONFIDENCE);
    }
    for (const v of r.deltas.flat()) {
      expect(v).toBeGreaterThanOrEqual(-0.01);
      expect(v).toBeLessThanOrEqual(0.04);
    }
    expect(r.suggestion).toMatch(/sit where the corners put them/);
  });

  it("corners moved 2-6 mm (one corner or the whole sheet): never a lowering, a reading beyond +0.04 or a global shift", () => {
    const base = analyzeLadder({ image: photo, layout, mesh, annotate: false }).corners!;
    const ppm = (base.backRight.x - base.backLeft.x) / (layout.sheet.x1 - layout.sheet.x0);
    const keys = ["frontLeft", "frontRight", "backRight", "backLeft"] as const;
    for (const [k, dx, dy] of [["frontLeft", 0, 2], ["backRight", 2, 0], ["backLeft", 0, 4], ["all", 4, 0], ["all", 0, -6]] as const) {
      const c = structuredClone(base);
      for (const kk of k === "all" ? keys : [k]) {
        c[kk].x += dx * ppm;
        c[kk].y += dy * ppm;
      }
      const r = analyzeLadder({ image: photo, layout, mesh, corners: c, annotate: false });
      expect(r.globalShift).toBeNull();
      for (const z of r.zones) {
        expect(z.delta).toBeGreaterThanOrEqual(-0.01);
        expect(z.delta).toBeLessThanOrEqual(0.04);
      }
    }
  });
});
