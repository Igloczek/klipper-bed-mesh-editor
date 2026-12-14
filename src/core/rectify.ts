import { applyHomography, solveHomography, type SheetCorners } from "./geometry";
import { createImage, type RgbaImage } from "./image";

/**
 * Warp the sheet to a `size`×`size` top-down view in canonical orientation:
 * bed back at the top, front at the bottom, bed left on the left.
 */
export function rectify(img: RgbaImage, corners: SheetCorners, size: number): RgbaImage {
  const s = size - 1;
  const h = solveHomography(
    [
      { x: 0, y: 0 },
      { x: s, y: 0 },
      { x: s, y: s },
      { x: 0, y: s },
    ],
    [corners.backLeft, corners.backRight, corners.frontRight, corners.frontLeft],
  );
  if (!h) throw new Error("Degenerate corners: cannot rectify");
  const out = createImage(size, size);
  const { width: w, height: hh, data } = img;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const p = applyHomography(h, { x, y });
      const o = (y * size + x) * 4;
      const fx = Math.max(0, Math.min(w - 1.001, p.x));
      const fy = Math.max(0, Math.min(hh - 1.001, p.y));
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const ax = fx - x0;
      const ay = fy - y0;
      const i00 = (y0 * w + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + w * 4;
      const i11 = i01 + 4;
      for (let k = 0; k < 3; k++) {
        const top = data[i00 + k] * (1 - ax) + data[i10 + k] * ax;
        const bot = data[i01 + k] * (1 - ax) + data[i11 + k] * ax;
        out.data[o + k] = top * (1 - ay) + bot * ay;
      }
      out.data[o + 3] = 255;
    }
  }
  return out;
}

/** Pixel window [x0,x1)×[y0,y1) of the rectified image belonging to mesh point (row, col). */
export function cellWindow(row: number, col: number, rows: number, cols: number, size: number) {
  const cx = (col / (cols - 1)) * (size - 1);
  const cy = (1 - row / (rows - 1)) * (size - 1);
  const hx = (size - 1) / (cols - 1) / 2;
  const hy = (size - 1) / (rows - 1) / 2;
  return {
    x0: Math.max(0, Math.round(cx - hx)),
    x1: Math.min(size, Math.round(cx + hx)),
    y0: Math.max(0, Math.round(cy - hy)),
    y1: Math.min(size, Math.round(cy + hy)),
    cx,
    cy,
  };
}
