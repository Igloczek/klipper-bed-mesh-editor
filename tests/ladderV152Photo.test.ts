/**
 * Real v1.5.2 ladder (245 mm bed, 3×3 zones of 4×4, offsets ±0.02/±0.06, 3.5 mm cut band), completed
 * and flat, backlit; the owner judged it a good print (no correction expected). Cropped above the
 * monitor's bezel branding (the sheet's front edge sits on the bezel) and re-encoded without EXIF.
 *
 * 235 of 264 ribs are found, all on the corners' grid (ribsOnGrid), so the patches are read from the
 * corners. The fiducial patch (zone 0,0 r3c1) is at −0.06: thin and see-through, it is classed
 * "missing" (bare screen), while the notch itself is found (score 0.155, margin 0.136). Before v1.5.3 a
 * missing fiducial patch blocked the corner-only fallback, so every zone was refused.
 *
 * Reading: in 6 of 9 zones the −0.06/−0.02 patches score as gaps that shrink as the offset rises, the
 * opposite of a real gap (thin, translucent, too-close patches), so no zone reads "ok": 4 show no clear
 * defect at any offset and the rest are uncertain. Every delta is 0, which is the owner's verdict.
 * With auto corners the notch score moves between 0.03 and 0.19 for ±1–2 mm of corner error (the notch
 * sits in a translucent patch); on this crop it reads 0.12 and the photo is refused (still all 0).
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { analyzeLadder } from "@/core/ladder/analyze";
import { validateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(240_000);

const layout = validateLayout(JSON.parse(fixtureText("ladder-v152-layout.json")));
const n = 16;
const mesh = { name: "default", points: Array.from({ length: n }, () => Array(n).fill(0)), minX: 14, minY: 14, maxX: 231, maxY: 231, xCount: n, yCount: n } as never;
const photo = fixtureImage("ladder-v152-backlit.jpg");
// The corners auto-detected on the uncropped photo, moved by the crop (300 px).
const corners = { backLeft: { x: 97, y: 87 }, backRight: { x: 1362, y: 87 }, frontRight: { x: 1336.9, y: 1322 }, frontLeft: { x: 117.1, y: 1322 } };
const fidIdx = layout.patches.findIndex((p) => p.zx === 0 && p.zy === 0 && p.i === layout.params.offsets.length - 1 && p.j === 1);

describe("real v1.5.2 ladder photo: see-through fiducial patch, faint ribs", () => {
  it("corners given: a fiducial patch classed missing does not block the corner-only reading when the notch is found", () => {
    const r = analyzeLadder({ image: photo, layout, mesh, corners, annotate: false });
    expect(r.registration!.applied).toBe(false);
    expect(r.registration!.ribsOnGrid).toBe(true);
    expect(r.orientation.score).toBeGreaterThanOrEqual(0.15);
    expect(r.orientation.agreesWithCorners).toBe(true);
    // The fiducial patch itself reads as missing (thin, translucent at −0.06).
    const zone00 = r.zones.find((z) => z.zx === 0 && z.zy === 0)!;
    const zp = layout.patches.filter((p) => p.zx === 0 && p.zy === 0);
    expect(zone00.patches[zp.indexOf(layout.patches[fidIdx])].missing).toBe(true);
    // The fallback ran: its note, and the flat zones named.
    expect(r.suggestion).toContain("read from the corners alone");
    expect(r.suggestion).toMatch(/[1-9] zone\(s\) show no clear defect at any offset/);
    expect(r.suggestion).not.toContain("The fiducial patch is missing");
    expect(r.globalShift).toBeNull();
    for (const row of r.deltas) for (const d of row) expect(Math.abs(d)).toBeLessThanOrEqual(0.02);
  });

  it("auto corners: no correction and no global shift either way", () => {
    const r = analyzeLadder({ image: photo, layout, mesh, annotate: false });
    expect(r.cornersSource).toBe("auto");
    expect(r.globalShift).toBeNull();
    for (const row of r.deltas) for (const d of row) expect(Math.abs(d)).toBeLessThanOrEqual(0.02);
  });
});
