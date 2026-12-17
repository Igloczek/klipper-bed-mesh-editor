export interface Point {
  x: number;
  y: number;
}

/**
 * Sheet corners in image pixels, named by their position on the *bed*:
 * front = mesh row 0 (the edge with the ANYCUBIC logo), left = mesh column 0.
 */
export interface SheetCorners {
  frontLeft: Point;
  frontRight: Point;
  backRight: Point;
  backLeft: Point;
}

/** 3×3 homography as 9 numbers, row-major, h[8] = 1. */
export type Homography = number[];

/** Solve the homography mapping src[i] -> dst[i] (4 point pairs). Returns null if degenerate. */
export function solveHomography(src: Point[], dst: Point[]): Homography | null {
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(u, v);
  }
  const n = 8;
  for (let i = 0; i < n; i++) {
    let max = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(a[j][i]) > Math.abs(a[max][i])) max = j;
    [a[i], a[max]] = [a[max], a[i]];
    [b[i], b[max]] = [b[max], b[i]];
    if (Math.abs(a[i][i]) < 1e-12) return null;
    for (let j = i + 1; j < n; j++) {
      const f = a[j][i] / a[i][i];
      b[j] -= f * b[i];
      for (let k = i; k < n; k++) a[j][k] -= f * a[i][k];
    }
  }
  const h = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = 0;
    for (let j = i + 1; j < n; j++) s += a[i][j] * h[j];
    h[i] = (b[i] - s) / a[i][i];
  }
  h.push(1);
  return h;
}

export function applyHomography(h: Homography, p: Point): Point {
  const w = h[6] * p.x + h[7] * p.y + h[8];
  return { x: (h[0] * p.x + h[1] * p.y + h[2]) / w, y: (h[3] * p.x + h[4] * p.y + h[5]) / w };
}

export function cornersToArray(c: SheetCorners): Point[] {
  return [c.frontLeft, c.frontRight, c.backRight, c.backLeft];
}

/** Shoelace area of a quad (absolute). */
export function quadArea(pts: Point[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/**
 * Why a detected quad is not the expected rectangle seen roughly from the front (null when it fits):
 * not convex, opposite sides differing more than 1 − `tolerance`, or width/height off `aspect` by as
 * much. Torn edges, strings or a busy background can pull a corner far off (one real ladder photo
 * gave a quad with sides of 838 and 1293 px).
 */
export function quadShapeProblem(c: SheetCorners, aspect: number, tolerance = 0.85, noun = "sheet"): string | null {
  const pts = [c.backLeft, c.backRight, c.frontRight, c.frontLeft];
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const d = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (d.y - b.y) - (b.y - a.y) * (d.x - b.x);
    const sg = Math.sign(cross);
    if (sg === 0 || (sign !== 0 && sg !== sign)) return sg === 0 ? "the outline is degenerate (three corners in a line)" : "the outline is not convex";
    sign = sg;
  }
  const d = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const top = d(c.backLeft, c.backRight);
  const bottom = d(c.frontLeft, c.frontRight);
  const left = d(c.backLeft, c.frontLeft);
  const right = d(c.backRight, c.frontRight);
  const ratio = (a: number, b: number) => Math.min(a, b) / Math.max(a, b);
  const got = (top + bottom) / (left + right);
  if (ratio(top, bottom) < tolerance) return `front and back edges differ ${Math.round((1 - ratio(top, bottom)) * 100)}%`;
  if (ratio(left, right) < tolerance) return `left and right edges differ ${Math.round((1 - ratio(left, right)) * 100)}%`;
  if (ratio(got, aspect) < tolerance) return `width/height ${got.toFixed(2)}, the ${noun} is ${aspect.toFixed(2)}`;
  return null;
}
