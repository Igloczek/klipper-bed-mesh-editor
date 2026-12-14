import type { CellClass } from "@/core/types";

export interface Region {
  name: string;
  expect: CellClass;
  rows: [number, number];
  cols: [number, number];
}

/** Owner-labelled regions (row 0 = bed front, col 0 = bed left). */
export const GROUND_TRUTH: Record<string, { mode: "backlit" | "on-bed"; regions: Region[]; restOk?: boolean }> = {
  "test7-phone-backlit.jpg": {
    mode: "backlit",
    restOk: true,
    regions: [
      { name: "back band gaps", expect: "too_high", rows: [11, 15], cols: [0, 12] },
      { name: "strongest gaps A", expect: "too_high", rows: [14, 15], cols: [5, 7] },
      { name: "strongest gaps B", expect: "too_high", rows: [12, 13], cols: [10, 11] },
      { name: "left edge ridges", expect: "too_close", rows: [4, 8], cols: [0, 1] },
      { name: "front-left ridges", expect: "too_close", rows: [0, 1], cols: [1, 3] },
    ],
  },
  "test2-phone-on-bed.jpg": {
    mode: "on-bed",
    regions: [
      { name: "front band ploughed", expect: "too_close", rows: [0, 4], cols: [0, 15] },
      { name: "back-right peeling", expect: "too_high", rows: [13, 15], cols: [12, 15] },
      // Grey translucent areas (centre and left), read off the rectified photo by the
      // implementer (not part of the owner labels; the owner only said "grey centre/left = OK").
      { name: "centre grey OK", expect: "ok", rows: [6, 12], cols: [4, 11] },
      { name: "left grey OK", expect: "ok", rows: [5, 13], cols: [0, 3] },
    ],
  },
};

export function cellsOf(region: Region): [number, number][] {
  const out: [number, number][] = [];
  for (let r = region.rows[0]; r <= region.rows[1]; r++)
    for (let c = region.cols[0]; c <= region.cols[1]; c++) out.push([r, c]);
  return out;
}

export function inAnyRegion(regions: Region[], r: number, c: number) {
  return regions.some((g) => r >= g.rows[0] && r <= g.rows[1] && c >= g.cols[0] && c <= g.cols[1]);
}
