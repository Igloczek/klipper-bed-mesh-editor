/**
 * The whole correction pipeline: mesh text + photo -> corrected mesh.
 * Pure (no I/O): used by the MCP server, the local web server and tests.
 */
import { extractMeshBlock, parseMesh, serializeMesh } from "@/utils/meshParser";
import type { BedMesh } from "@/types/mesh";
import { annotate } from "./annotate";
import { classifyFeatures } from "./classify";
import { detectCorners } from "./corners";
import { applyDeltas, computeDeltas } from "./deltas";
import { cellFeatures } from "./features";
import { cornersToArray, quadArea, type SheetCorners } from "./geometry";
import { decodeImage, encodeImagePng, type RgbaImage } from "./image";
import { rectify } from "./rectify";
import {
  DEFAULT_CORRECTION,
  type Classification,
  type CorrectInput,
  type CorrectionOptions,
  type CorrectResult,
  type PhotoMode,
} from "./types";

export const ANALYSIS_SIZE = 1280;
export const ANNOTATED_SIZE = 768;

/** Parse a pasted `[bed_mesh …]` block or a whole printer.cfg. */
export function parseMeshText(text: string, profile?: string): BedMesh {
  const block = extractMeshBlock(text, profile) ?? text;
  const mesh = parseMesh(block);
  if (!mesh) throw new Error("No bed mesh points found. Paste the `#*# [bed_mesh …]` block from printer.cfg.");
  const cols = mesh.points[0].length;
  if (mesh.points.length < 3 || cols < 3 || mesh.points.some((r) => r.length !== cols)) {
    throw new Error("Bed mesh must be a rectangular grid of at least 3×3 points.");
  }
  return mesh;
}

export function validateCorners(c: SheetCorners, img: { width: number; height: number }) {
  const pts = cornersToArray(c);
  for (const p of pts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error("Corner coordinates must be numbers");
    const slack = Math.max(img.width, img.height) * 0.05;
    if (p.x < -slack || p.y < -slack || p.x > img.width + slack || p.y > img.height + slack) {
      throw new Error(`Corner (${p.x}, ${p.y}) lies outside the ${img.width}×${img.height} image`);
    }
  }
  if (quadArea(pts) < img.width * img.height * 0.02) throw new Error("Corners enclose too small an area");
}

export function analyse(img: RgbaImage, mesh: BedMesh, mode: PhotoMode, corners: SheetCorners) {
  const rect = rectify(img, corners, ANALYSIS_SIZE);
  const features = cellFeatures(rect, mesh.points.length, mesh.points[0].length);
  return classifyFeatures(features, mode);
}

export function correctMesh(input: CorrectInput, decoded?: RgbaImage): CorrectResult {
  const opts = { ...DEFAULT_CORRECTION, ...stripUndefined(input.options ?? {}) };
  const mesh = parseMeshText(input.meshText);
  const img = decoded ?? decodeImage(input.image);
  const rotation = input.rotation ?? 0;
  const flip = input.flip ?? false;
  let corners: SheetCorners;
  let cornersSource: "auto" | "manual";
  if (input.corners) {
    validateCorners(input.corners, img);
    corners = input.corners;
    cornersSource = "manual";
  } else {
    corners = detectCorners(img, input.mode, rotation, flip);
    cornersSource = "auto";
  }
  const classification = analyse(img, mesh, input.mode, corners);
  return finishCorrection(img, mesh, corners, cornersSource, classification, opts);
}

/** Deltas, corrected mesh and annotated image for an existing classification. */
export function finishCorrection(
  img: RgbaImage,
  mesh: BedMesh,
  corners: SheetCorners,
  cornersSource: "auto" | "manual",
  classification: Classification,
  opts: CorrectionOptions,
): CorrectResult {
  const deltas = computeDeltas(classification, opts);
  const corrected = applyDeltas(mesh, deltas);
  const annotatedPng = encodeImagePng(annotate(rectify(img, corners, ANNOTATED_SIZE), classification, deltas));
  const flat = classification.cells.flat();
  const allDeltas = deltas.flat();
  return {
    mesh: serializeMesh(corrected),
    meshName: mesh.name,
    deltas,
    classification,
    corners,
    cornersSource,
    annotatedPng,
    summary: {
      ok: flat.filter((c) => c.cls === "ok").length,
      tooClose: flat.filter((c) => c.cls === "too_close").length,
      tooHigh: flat.filter((c) => c.cls === "too_high").length,
      maxRaise: Math.max(0, ...allDeltas),
      maxLower: Math.min(0, ...allDeltas),
    },
    options: opts,
  };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Text grid of deltas, row 0 (front) at the bottom like the bed seen from the front. */
export function formatDeltaGrid(deltas: number[][]): string {
  const lines = deltas.map(
    (row, r) => `${String(r).padStart(2)} | ` + row.map((d) => (d === 0 ? "0" : (d > 0 ? "+" : "") + d.toFixed(3)).padStart(6)).join(" "),
  );
  return [...lines.reverse(), `     (row 0 = front, col 0 = left; + raises nozzle)`].join("\n");
}
