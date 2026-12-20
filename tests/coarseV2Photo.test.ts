import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { validateCoarseLayout } from "@/core/ladder/coarse";
import { analyzeCoarse } from "@/core/ladder/coarseAnalyze";
import { fixtureImage, fixtureText } from "./helpers/fixtures";

setDefaultTimeout(120_000);

// Real second coarse test (2026-12-20), backlit, the sheet resting on the monitor bezel with a lit CO2
// display below it (cropped, halved, logo painted out). Ground truth: position_endstop 3.830 → 3.730
// (+0.10 global) after the first coarse test; this one centred at −0.01 (manual corners: best −0.01,
// all 9 present). Auto corners used to take the CO2 display's blob as the sheet's front: 6/9 "missing".
const layout = validateCoarseLayout(fixtureText("coarse2-layout.json"));
const image = fixtureImage("coarse2-backlit-co2.jpg");

describe("coarse v2 real photo, lit object below the bezel", () => {
  it("auto corners stay on the sheet and read the nozzle as about right", () => {
    const r = analyzeCoarse({ image, layout, mode: "backlit", annotate: false });
    // Front corners on the sheet (y ≈ 1070 in the fixture), not on the CO2 display (y ≈ 1710).
    expect(Math.max(r.corners.frontLeft.y, r.corners.frontRight.y)).toBeLessThan(1120);
    expect(r.patches.every((p) => p.state === "present")).toBe(true);
    expect(r.orientation.flipped).toBe("none");
    expect(r.status).toBe("ok");
    expect(r.nozzle).toBe("ok");
    expect(Math.abs(r.bestOffset)).toBeLessThanOrEqual(0.025);
    expect(r.action.positionEndstopDelta).toBe(0);
  });
});
