import { solveHomography } from "@/core/geometry";

/**
 * Computes the perspective transform matrix for CSS matrix3d.
 * Maps src points (quadrilateral) to dst points.
 */
export function getPerspectiveMatrix(
  src: { x: number; y: number }[],
  dst: { x: number; y: number }[],
): string {
  const m = solveHomography(src, dst);
  if (!m) return "none";
  // 3×3 homography (h8 = 1) -> column-major 4×4 for CSS matrix3d.
  const m3d = [m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, m[8]];
  return `matrix3d(${m3d.join(",")})`;
}
