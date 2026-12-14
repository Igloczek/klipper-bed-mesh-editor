import { describe, expect, it } from "bun:test";
import { detectCorners, detectQuad, nameCorners } from "@/core/corners";
import { applyHomography, solveHomography, type Point, type SheetCorners } from "@/core/geometry";
import { createImage } from "@/core/image";
import { rectify } from "@/core/rectify";
import { getPerspectiveMatrix } from "@/utils/perspective";
import { fixtureImage } from "./helpers/fixtures";

function dist(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function expectNear(c: SheetCorners, ref: Record<keyof SheetCorners, [number, number]>, tol: number) {
  for (const k of Object.keys(ref) as (keyof SheetCorners)[]) {
    const d = dist(c[k], { x: ref[k][0], y: ref[k][1] });
    if (d > tol) throw new Error(`${k} off by ${d.toFixed(1)}px: got ${c[k].x.toFixed(0)},${c[k].y.toFixed(0)}`);
  }
}

/** Synthetic photo: dark frame, bright sheet quad. */
function synthetic(quad: Point[], w = 800, h = 600) {
  const img = createImage(w, h);
  const H = solveHomography(quad, [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ])!;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = applyHomography(H, { x, y });
      const inside = p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
      const o = (y * w + x) * 4;
      const noise = ((x * 7 + y * 13) % 11) - 5;
      const v = inside ? 200 : 40;
      img.data[o] = v + noise + (inside ? 10 : 0);
      img.data[o + 1] = v + noise;
      img.data[o + 2] = v + noise - (inside ? 25 : 0);
      img.data[o + 3] = 255;
    }
  return img;
}

describe("homography", () => {
  it("maps the four point pairs exactly", () => {
    const src = [
      { x: 10, y: 20 },
      { x: 300, y: 5 },
      { x: 320, y: 280 },
      { x: 0, y: 260 },
    ];
    const dst = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    const h = solveHomography(src, dst)!;
    src.forEach((p, i) => expect(dist(applyHomography(h, p), dst[i])).toBeLessThan(1e-6));
    expect(getPerspectiveMatrix(src, dst)).toStartWith("matrix3d(");
  });
});

describe("corner detection", () => {
  const quad = [
    { x: 150, y: 90 },
    { x: 640, y: 110 },
    { x: 690, y: 520 },
    { x: 110, y: 500 },
  ];

  it("finds a synthetic sheet within a few pixels (on-bed)", () => {
    const q = detectQuad(synthetic(quad), "on-bed");
    [q.tl, q.tr, q.br, q.bl].forEach((p, i) => expect(dist(p, quad[i])).toBeLessThan(6));
  });

  it("backlit on a warm-white screen with the sheet resting on a black bezel: finds the sheet, not the screen", () => {
    // Screen (228, 229, 218) is as "warm" as the translucent sheet (165, 155, 140) but much brighter;
    // the bezel is black and touches the sheet's bottom edge.
    const w = 800;
    const h = 700;
    const img = createImage(w, h);
    const sheet = { x0: 120, y0: 120, x1: 680, y1: 560 };
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const noise = ((x * 7 + y * 13) % 11) - 5;
        const inSheet = x >= sheet.x0 && x < sheet.x1 && y >= sheet.y0 && y < sheet.y1;
        const c = y >= sheet.y1 ? [12, 11, 10] : inSheet ? [165, 155, 140] : [228, 229, 218];
        img.data[o] = c[0] + noise;
        img.data[o + 1] = c[1] + noise;
        img.data[o + 2] = c[2] + noise;
        img.data[o + 3] = 255;
      }
    const q = detectQuad(img, "backlit", { closeRadius: 3 });
    const ref = [
      { x: sheet.x0, y: sheet.y0 },
      { x: sheet.x1, y: sheet.y0 },
      { x: sheet.x1, y: sheet.y1 },
      { x: sheet.x0, y: sheet.y1 },
    ];
    [q.tl, q.tr, q.br, q.bl].forEach((p, i) => expect(dist(p, ref[i])).toBeLessThan(6));
  });

  it("names corners by bed position, honouring rotation and flip", () => {
    const q = { tl: quad[0], tr: quad[1], br: quad[2], bl: quad[3] };
    const c0 = nameCorners(q, 800, 600, 0, false);
    expect(c0.frontLeft).toEqual(quad[3]);
    expect(c0.backRight).toEqual(quad[1]);
    // Photo taken with the bed front on the right side -> rotate 90° clockwise.
    const c90 = nameCorners(q, 800, 600, 90, false);
    expect(c90.frontLeft).toEqual(quad[2]);
    expect(c90.frontRight).toEqual(quad[1]);
    const cf = nameCorners(q, 800, 600, 0, true);
    expect(cf.frontLeft).toEqual(quad[2]);
    expect(cf.backLeft).toEqual(quad[1]);
  });

  it("rectify puts the bed front at the bottom", () => {
    const img = synthetic(quad);
    // mark the front-left corner region red
    const c = nameCorners({ tl: quad[0], tr: quad[1], br: quad[2], bl: quad[3] }, 800, 600);
    for (let y = 470; y < 495; y++) for (let x = 120; x < 150; x++) img.data[(y * 800 + x) * 4] = 255;
    const r = rectify(img, c, 100);
    const red = (x: number, y: number) => r.data[(y * 100 + x) * 4] - r.data[(y * 100 + x) * 4 + 1];
    expect(red(3, 96)).toBeGreaterThan(40);
    expect(red(96, 3)).toBeLessThan(40);
  });

  // Reference corners read off the photos (pixels), bed front at the bottom.
  it("finds the sheet in the backlit phone photos", () => {
    expectNear(
      detectCorners(fixtureImage("test7-phone-backlit.jpg"), "backlit"),
      { frontLeft: [137, 1688], frontRight: [1408, 1683], backRight: [1408, 407], backLeft: [113, 412] },
      20,
    );
    expectNear(
      detectCorners(fixtureImage("test8-phone-backlit.jpg"), "backlit"),
      { frontLeft: [100, 1670], frontRight: [1410, 1670], backRight: [1410, 370], backLeft: [100, 362] },
      25,
    );
  });

  it("finds the sheet (not the PEI plate) in the on-bed phone photo", () => {
    expectNear(
      detectCorners(fixtureImage("test2-phone-on-bed.jpg"), "on-bed"),
      { frontLeft: [118, 1627], frontRight: [1462, 1620], backRight: [1376, 326], backLeft: [196, 441] },
      25,
    );
  });
});
