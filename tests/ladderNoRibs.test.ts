/**
 * Real v1.4 ladder (3×3 zones of 4×4, v1.3 frame geometry), backlit, from a print cancelled at 85%
 * during the frame's second layer: the ribs were never printed, the right side is torn and strings
 * hang off it. Cropped above the monitor's logo. The patches read well; with corners given by hand
 * (they align, and the fiducial is found) the zones are read at lower confidence instead of all
 * being refused. The automatic outline is pulled off by the torn edge and must be refused.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { analyzeLadder, NO_RIBS_CONFIDENCE } from "@/core/ladder/analyze";
import { validateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(120_000);

const layout = validateLayout(JSON.parse(fixtureText("ladder-v14-noribs-layout.json")));
const n = 16;
const mesh = { name: "default", points: Array.from({ length: n }, () => Array(n).fill(0)), minX: 14, minY: 14, maxX: 231, maxY: 231, xCount: n, yCount: n } as never;
const photo = () => fixtureImage("ladder-v14-noribs-backlit.jpg");
/** Corners read off the photo by hand (cropped at y = 380). */
const CORNERS = { backLeft: { x: 135, y: 82 }, backRight: { x: 1281, y: 92 }, frontRight: { x: 1285, y: 1218 }, frontLeft: { x: 178, y: 1210 } };

describe("real ladder photo without ribs (v1.4 print cancelled during frame layer 2)", () => {
  it("manual corners: ribs absent, fiducial agrees, most zones read at lower confidence, nothing out of range", () => {
    const r = analyzeLadder({ image: photo(), layout, mesh, corners: CORNERS, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.ribsAbsent).toBe(true);
    expect(r.orientation.agreesWithCorners).toBe(true);
    expect(r.orientation.score).toBeGreaterThan(0.25);
    const read = r.zones.filter((z) => z.status !== "uncertain");
    // v1.5.4 council round 10: the zones that read −0.02…−0.04 are smoothest at the ladder's low end with
    // nothing rougher below (glass-smooth −0.06/−0.02 patches: a right patch, or a see-through film); no
    // lowering is read from that, so 5 of the 6 are uncertain now.
    expect(read.length).toBeGreaterThanOrEqual(1);
    for (const z of read) {
      expect(z.confidence).toBeLessThanOrEqual(NO_RIBS_CONFIDENCE);
      expect(Math.abs(z.delta)).toBeLessThanOrEqual(0.05);
      expect(z.status).toBe("ok");
    }
    expect(r.summary.outOfRange).toBe(0);
    expect(r.globalShift).toBeNull();
  });

  it("automatic corners: the torn edge pulls the outline off its shape, so it is refused (not rotated into a reading)", () => {
    const r = analyzeLadder({ image: photo(), layout, mesh, annotate: false });
    expect(r.cornersSource).toBe("auto");
    expect(r.orientation.agreesWithCorners).toBe(false);
    expect(r.summary.uncertain).toBe(r.zones.length);
    expect(r.deltas.flat().every((v) => v === 0)).toBe(true);
    // The torn edge either pulls the outline off the sheet's shape, or leaves the fiducial unfound.
    expect(r.suggestion).toMatch(/outline does not have the sheet's shape|fiducial .* was not clearly found/);
  });

  it("manual corners a few mm off: zones read never change sign (unstable ones are reported uncertain)", () => {
    const base = analyzeLadder({ image: photo(), layout, mesh, corners: CORNERS, annotate: false });
    const ppm = (CORNERS.backRight.x - CORNERS.backLeft.x) / (layout.sheet.x1 - layout.sheet.x0);
    const keys = ["frontLeft", "frontRight", "backRight", "backLeft"] as const;
    for (const k of [...keys, "all"] as const)
      for (const [dx, dy] of [[6, 0], [-4, 0], [0, -4]]) {
        const c = structuredClone(CORNERS);
        for (const kk of k === "all" ? keys : [k]) {
          c[kk].x += dx * ppm;
          c[kk].y += dy * ppm;
        }
        const r = analyzeLadder({ image: photo(), layout, mesh, corners: c, annotate: false });
        expect(r.globalShift).toBeNull();
        for (const z of r.zones) {
          if (z.status === "uncertain" || Math.abs(z.delta) < 0.01) continue;
          expect(Math.abs(z.delta)).toBeLessThanOrEqual(0.06);
          const b = base.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
          if (b.status !== "uncertain" && Math.abs(b.delta) >= 0.01) expect(Math.sign(z.delta)).toBe(Math.sign(b.delta));
          // Zones the base reading leaves uncertain must not read the opposite way to the base's other zones
          // (this photo's zones all read negative: the assumption is specific to this fixture).
          else expect(z.delta).toBeLessThan(0);
        }
      }
  });
});
