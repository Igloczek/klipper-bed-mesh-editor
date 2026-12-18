/**
 * Real v1.5.3 ladder (3×3 zones of 4×4, offsets ±0.02/±0.06, 6.5 mm cut band), backlit, frame ribs all
 * found. Owner's reading of the print (and the close-up / side-light photos): the −0.06 patches are thin
 * and over-squished (the bed texture shows through them, they leak light and look sparkly), the +0.06
 * ones are the smoothest: the nozzle is too CLOSE, by about +0.04…+0.06.
 *
 * The v1.0 brightness scorer read the light leaking through the thin −0.06 patches as gaps and fired
 * "GLOBAL SHIFT: nozzle too HIGH, position_endstop +0.060" (would have lowered a nozzle that was already
 * too close). v1.5.4 reads the extrusion-line texture instead (smoothest offset = right).
 * Cropped above the monitor's bezel (branding, desk items), re-encoded without EXIF.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { analyzeLadder, formatZoneGrid } from "@/core/ladder/analyze";
import { validateLayout } from "@/core/ladder/layout";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(240_000);

const layout = validateLayout(JSON.parse(fixtureText("ladder-v153-layout.json")));
const n = 16;
const mesh = { name: "default", points: Array.from({ length: n }, () => Array(n).fill(0)), minX: 14, minY: 14, maxX: 231, maxY: 231, xCount: n, yCount: n } as never;
const photo = fixtureImage("ladder-v153-backlit.jpg");

describe("real v1.5.3 ladder photo: thin over-squished low patches leak light (inverted reading regression)", () => {
  it("auto corners: every zone reads too close (raise +0.02…+0.06), never too high, no lowering global shift", () => {
    const r = analyzeLadder({ image: photo, layout, mesh, annotate: false });
    const grid = formatZoneGrid(layout, r.zones);
    expect(r.cornersSource).toBe("auto");
    expect(r.registration!.applied).toBe(true);
    expect(r.orientation.agreesWithCorners).toBe(true);
    // Never "nozzle too HIGH": no lowering anywhere, no lowering shift.
    expect(r.globalShift?.direction, grid).not.toBe("lower");
    expect(r.summary.maxLower, grid).toBe(0);
    const read = r.zones.filter((z) => z.status !== "uncertain");
    expect(read.length, grid).toBeGreaterThanOrEqual(7);
    for (const z of read) {
      expect(z.delta, grid).toBeGreaterThanOrEqual(0.02);
      expect(z.delta, grid).toBeLessThanOrEqual(0.06);
      if (z.status === "out_of_range") expect(z.direction).toBe("raise");
    }
    // The −0.06 patches (rough, see-through-ish) are scored too close.
    const low = r.zones.flatMap((z) => z.patches).filter((p) => p.offset === -0.06 && !p.missing);
    expect(low.filter((p) => p.score < 0).length / low.length).toBeGreaterThan(0.9);
  });
});
