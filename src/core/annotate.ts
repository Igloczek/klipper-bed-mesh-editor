/**
 * Annotated rectified sheet: grid, colour-coded cells and per-point deltas,
 * drawn with a tiny built-in bitmap font so it stays dependency-free.
 */
import { createImage, type RgbaImage } from "./image";
import { cellWindow } from "./rectify";
import type { Classification } from "./types";

// 3×5 glyphs, rows top->bottom, 3 bits each (MSB = left).
const GLYPHS: Record<string, number[]> = {
  "0": [7, 5, 5, 5, 7],
  "1": [2, 6, 2, 2, 7],
  "2": [7, 1, 7, 4, 7],
  "3": [7, 1, 7, 1, 7],
  "4": [5, 5, 7, 1, 1],
  "5": [7, 4, 7, 1, 7],
  "6": [7, 4, 7, 5, 7],
  "7": [7, 1, 1, 1, 1],
  "8": [7, 5, 7, 5, 7],
  "9": [7, 5, 7, 1, 7],
  "+": [0, 2, 7, 2, 0],
  "-": [0, 0, 7, 0, 0],
  ".": [0, 0, 0, 0, 2],
  F: [7, 4, 6, 4, 4],
  R: [6, 5, 6, 5, 5],
  O: [7, 5, 5, 5, 7],
  N: [5, 7, 7, 7, 5],
  T: [7, 2, 2, 2, 2],
  B: [6, 5, 6, 5, 6],
  A: [2, 5, 7, 5, 5],
  C: [7, 4, 4, 4, 7],
  K: [5, 5, 6, 5, 5],
  L: [4, 4, 4, 4, 7],
  E: [7, 4, 6, 4, 7],
  I: [7, 2, 2, 2, 7],
  G: [7, 4, 5, 5, 7],
  H: [5, 5, 7, 5, 5],
  "<": [1, 2, 4, 2, 1],
  ">": [4, 2, 1, 2, 4],
  " ": [0, 0, 0, 0, 0],
};

type Rgb = [number, number, number];

function blendPx(img: RgbaImage, x: number, y: number, c: Rgb, a: number) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 4;
  img.data[o] = img.data[o] * (1 - a) + c[0] * a;
  img.data[o + 1] = img.data[o + 1] * (1 - a) + c[1] * a;
  img.data[o + 2] = img.data[o + 2] * (1 - a) + c[2] * a;
  img.data[o + 3] = 255;
}

export function textWidth(text: string, scale: number) {
  return text.length * 4 * scale - scale;
}

export function drawText(img: RgbaImage, text: string, x: number, y: number, scale: number, color: Rgb, shadow = true) {
  const draw = (ox: number, oy: number, c: Rgb) => {
    let cx = ox;
    for (const ch of text.toUpperCase()) {
      const g = GLYPHS[ch] ?? GLYPHS[" "];
      for (let gy = 0; gy < 5; gy++)
        for (let gx = 0; gx < 3; gx++)
          if (g[gy] & (4 >> gx))
            for (let sy = 0; sy < scale; sy++)
              for (let sx = 0; sx < scale; sx++) blendPx(img, cx + gx * scale + sx, oy + gy * scale + sy, c, 1);
      cx += 4 * scale;
    }
  };
  if (shadow) draw(x + 1, y + 1, [0, 0, 0]);
  draw(x, y, color);
}

const COLORS: Record<string, Rgb> = {
  too_close: [235, 90, 40], // raise
  too_high: [40, 110, 235], // lower
  ok: [60, 190, 90],
};

/**
 * @param rect rectified sheet in canonical orientation (back at top, front at bottom).
 */
export function annotate(rect: RgbaImage, cls: Classification, deltas: number[][]): RgbaImage {
  const S = rect.width;
  const margin = 28;
  const W = S + margin * 2;
  const out = createImage(W, W);
  out.data.fill(255);
  for (let i = 0; i < W * W; i++) {
    out.data[i * 4] = out.data[i * 4 + 1] = out.data[i * 4 + 2] = 24;
  }
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const s = (y * S + x) * 4;
      const d = ((y + margin) * W + x + margin) * 4;
      out.data[d] = rect.data[s];
      out.data[d + 1] = rect.data[s + 1];
      out.data[d + 2] = rect.data[s + 2];
    }
  }
  const { rows, cols } = cls;
  const scale = S >= 700 ? 2 : 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cell = cls.cells[r][c];
      const w = cellWindow(r, c, rows, cols, S);
      if (cell.cls !== "ok") {
        const a = 0.15 + 0.35 * cell.confidence;
        for (let y = w.y0; y < w.y1; y++)
          for (let x = w.x0; x < w.x1; x++) blendPx(out, x + margin, y + margin, COLORS[cell.cls], a);
      }
      // cell border
      for (let x = w.x0; x < w.x1; x++) {
        blendPx(out, x + margin, w.y0 + margin, [255, 255, 255], 0.35);
      }
      for (let y = w.y0; y < w.y1; y++) {
        blendPx(out, w.x0 + margin, y + margin, [255, 255, 255], 0.35);
      }
      // mesh point marker
      const px = Math.round(w.cx) + margin;
      const py = Math.round(w.cy) + margin;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) blendPx(out, px + dx, py + dy, COLORS[cell.cls], 1);
      const d = deltas[r]?.[c] ?? 0;
      if (d !== 0) {
        const label = (d > 0 ? "+" : "") + d.toFixed(3).replace(/^(-?)0\./, "$1.");
        const tw = textWidth(label, scale);
        const tx = Math.round(Math.min(Math.max(w.cx - tw / 2, w.x0 + 1), w.x1 - tw - 1)) + margin;
        const ty = Math.round(Math.min(w.cy + 4, w.y1 - 5 * scale - 1)) + margin;
        drawText(out, label, tx, ty, scale, [255, 255, 255]);
      }
    }
  }
  // axis labels: column numbers at the bottom (front), row numbers on the left
  for (let c = 0; c < cols; c++) {
    const w = cellWindow(0, c, rows, cols, S);
    const t = String(c);
    drawText(out, t, Math.round(w.cx - textWidth(t, 1) / 2) + margin, S + margin + 6, 1, [220, 220, 220], false);
  }
  for (let r = 0; r < rows; r++) {
    const w = cellWindow(r, 0, rows, cols, S);
    const t = String(r);
    drawText(out, t, margin - textWidth(t, 1) - 6, Math.round(w.cy - 2) + margin, 1, [220, 220, 220], false);
  }
  drawText(out, "FRONT", Math.round(W / 2 - textWidth("FRONT", 2) / 2), W - 12, 2, [255, 210, 80], false);
  drawText(out, "BACK", Math.round(W / 2 - textWidth("BACK", 2) / 2), 4, 2, [255, 210, 80], false);
  return out;
}
