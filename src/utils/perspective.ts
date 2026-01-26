/**
 * Computes the perspective transform matrix for CSS matrix3d.
 * Maps src points (quadrilateral) to dst points (square).
 */

export function getPerspectiveMatrix(
  src: { x: number; y: number }[],
  dst: { x: number; y: number }[],
): string {
  // Solve for transformation matrix mapping src to dst
  // Using the algorithm: dst = M * src
  // We actually need mapping from 'final screen quad' (dst) to 'image content quad' (src)
  // so that the background-image appears rectified.

  // Wait, if we apply the transform to the DIV, we want to map:
  // Points in DIV space (dst) -> Points in original Image space (src)?
  // No, if we want the quad defined by 'src' to fill the 'dst' area,
  // we map 'src' points to 'dst' corners.

  const p1 = src;
  const p2 = dst;

  function solve(
    p1: { x: number; y: number }[],
    p2: { x: number; y: number }[],
  ) {
    const a = [];
    for (let i = 0; i < 4; i++) {
      a.push([
        p1[i].x,
        p1[i].y,
        1,
        0,
        0,
        0,
        -p2[i].x * p1[i].x,
        -p2[i].x * p1[i].y,
      ]);
      a.push([
        0,
        0,
        0,
        p1[i].x,
        p1[i].y,
        1,
        -p2[i].y * p1[i].x,
        -p2[i].y * p1[i].y,
      ]);
    }

    const b = [];
    for (let i = 0; i < 4; i++) {
      b.push(p2[i].x);
      b.push(p2[i].y);
    }

    // Gaussian elimination to solve h = a^-1 * b
    const h = gauss(a, b);
    if (!h) return null;
    h.push(1); // h8
    return h;
  }

  function gauss(a: number[][], b: number[]) {
    const n = a.length;
    for (let i = 0; i < n; i++) {
      let max = i;
      for (let j = i + 1; j < n; j++) {
        if (Math.abs(a[j][i]) > Math.abs(a[max][i])) max = j;
      }
      [a[i], a[max]] = [a[max], a[i]];
      [b[i], b[max]] = [b[max], b[i]];

      if (Math.abs(a[i][i]) < 1e-10) return null;

      for (let j = i + 1; j < n; j++) {
        const f = a[j][i] / a[i][i];
        b[j] -= f * b[i];
        for (let k = i; k < n; k++) {
          a[j][k] -= f * a[i][k];
        }
      }
    }

    const x = new Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let s = 0;
      for (let j = i + 1; j < n; j++) {
        s += a[i][j] * x[j];
      }
      x[i] = (b[i] - s) / a[i][i];
    }
    return x;
  }

  const m = solve(p1, p2);
  if (!m) return "none";

  // CSS matrix3d is column-major 4x4
  // Our 3x3 matrix H is:
  // h0 h1 h2
  // h3 h4 h5
  // h6 h7 h8 (h8=1)

  // Mapping (x, y, 1) to (x', y', w'):
  // x' = h0*x + h1*y + h2
  // y' = h3*x + h4*y + h5
  // w' = h6*x + h7*y + 1

  // In matrix3d(a1, b1, c1, d1, a2, b2, c2, d2, a3, b3, c3, d3, a4, b4, c4, d4)
  // Col 1: a1, b1, c1, d1 -> h0, h3, 0, h6
  // Col 2: a2, b2, c2, d2 -> h1, h4, 0, h7
  // Col 3: a3, b3, c3, d3 -> 0,  0,  1, 0
  // Col 4: a4, b4, c4, d4 -> h2, h5, 0, 1

  const m3d = [
    m[0],
    m[3],
    0,
    m[6],
    m[1],
    m[4],
    0,
    m[7],
    0,
    0,
    1,
    0,
    m[2],
    m[5],
    0,
    m[8],
  ];

  return `matrix3d(${m3d.join(",")})`;
}
