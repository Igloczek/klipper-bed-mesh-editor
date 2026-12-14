/**
 * Per-cell image features of a rectified sheet. All luminance-based features
 * are normalised by the sheet's median luminance so exposure doesn't matter.
 */
import { boxBlur, luma, type RgbaImage } from "./image";
import { cellWindow } from "./rectify";

export interface CellFeatures {
  /** % of pixels much brighter (or more colourful) than their surroundings: light leaks / gaps. */
  speck: number;
  /** % of pixels much darker than their surroundings at mid scale: ridge shadows / holes. */
  dark: number;
  /** % of pixels much darker at fine scale: dark bed showing through gaps (on-bed). */
  hole: number;
  /** RMS of mid-frequency luminance (ridges, waves), in % of median luminance. */
  mid: number;
  /** Mean luminance relative to the sheet median (1 = median). */
  lum: number;
  /** Mean warmth (R-B) relative to luminance, in %. Cream is warm, translucent grey less so. */
  warm: number;
  /** % of pixels that look like bare (gold, warm, dark) bed showing through: gaps / peeling (on-bed). */
  bare: number;
}

/** Replace a `b`-pixel frame with the nearest interior pixel so sheet edges don't leak into filters. */
function padEdges(src: Float32Array, s: number, b: number): Float32Array {
  const out = src.slice();
  for (let y = 0; y < s; y++) {
    const sy = Math.min(s - 1 - b, Math.max(b, y));
    for (let x = 0; x < s; x++) {
      const sx = Math.min(s - 1 - b, Math.max(b, x));
      if (sx !== x || sy !== y) out[y * s + x] = src[sy * s + sx];
    }
  }
  return out;
}

function median(values: Float32Array | number[]): number {
  const a = Array.from(values).sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)] ?? 0;
}

export function cellFeatures(rect: RgbaImage, rows: number, cols: number): CellFeatures[][] {
  const S = rect.width;
  const N = S * S;
  const edge = Math.round(S * 0.012);
  const rawL = luma(rect);
  const L = padEdges(rawL, S, edge);
  const sat = new Float32Array(N);
  const warmPx = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const r = rect.data[i * 4];
    const g = rect.data[i * 4 + 1];
    const b = rect.data[i * 4 + 2];
    sat[i] = Math.max(r, g, b) - Math.min(r, g, b);
    warmPx[i] = r - b;
  }
  const satP = padEdges(sat, S, edge);
  const warmP = padEdges(warmPx, S, edge);
  const cellPx = S / Math.max(rows, cols);
  const big = Math.max(4, Math.round(cellPx * 0.3));
  const bg = boxBlur(L, S, S, big);
  const satBg = boxBlur(satP, S, S, big);
  const fine = boxBlur(L, S, S, Math.max(1, Math.round(cellPx * 0.03)));
  const midBlur = boxBlur(L, S, S, Math.max(2, Math.round(cellPx * 0.04)));
  // Median over the sheet interior, sampled.
  const sampleL: number[] = [];
  for (let i = 0; i < N; i += 97) sampleL.push(L[i]);
  const med = Math.max(1, median(sampleL));
  const k = med / 100; // 1% of median luminance
  const warmSample: number[] = [];
  for (let i = 0; i < N; i += 97) warmSample.push(warmP[i] / Math.max(1, L[i]));
  const warmRef = median(warmSample);

  const out: CellFeatures[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: CellFeatures[] = [];
    for (let c = 0; c < cols; c++) {
      const w = cellWindow(r, c, rows, cols, S);
      let n = 0,
        speck = 0,
        dark = 0,
        hole = 0,
        mid2 = 0,
        lum = 0,
        warm = 0,
        bare = 0;
      // Edge cells: keep a full cell-sized window, shifted inward, so the
      // sheet border (shadows, bevel) doesn't dominate the features.
      const span = (a0: number, a1: number, full: number) => {
        let s0 = Math.max(a0, edge);
        let s1 = Math.min(a1, S - edge);
        if (s1 - s0 < full) {
          if (s0 === edge) s1 = Math.min(S - edge, s0 + full);
          else s0 = Math.max(edge, s1 - full);
        }
        return [s0, s1];
      };
      const fullX = Math.round((S - 1) / (cols - 1));
      const fullY = Math.round((S - 1) / (rows - 1));
      const [y0, y1] = span(w.y0, w.y1, fullY);
      const [x0, x1] = span(w.x0, w.x1, fullX);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = y * S + x;
          n++;
          const d = (L[i] - bg[i]) / k;
          if (d > 11 || satP[i] - satBg[i] > 25) speck++;
          const dm = (midBlur[i] - bg[i]) / k;
          mid2 += dm * dm;
          if (dm < -3.5) dark++;
          if ((fine[i] - bg[i]) / k < -15) hole++;
          lum += L[i];
          warm += warmP[i] / Math.max(1, L[i]);
          if (warmP[i] / Math.max(1, L[i]) > warmRef + 0.12 && L[i] < bg[i]) bare++;
        }
      }
      n = Math.max(1, n);
      row.push({
        speck: (100 * speck) / n,
        dark: (100 * dark) / n,
        hole: (100 * hole) / n,
        mid: Math.sqrt(mid2 / n),
        lum: lum / n / med,
        warm: (100 * warm) / n,
        bare: (100 * bare) / n,
      });
    }
    out.push(row);
  }
  return out;
}
