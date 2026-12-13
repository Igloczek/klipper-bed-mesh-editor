import type { BedMesh } from "@/types/mesh";

export interface BedPreset {
  id: string;
  name: string;
  width: number;
  depth: number;
}

export const BED_PRESETS: readonly BedPreset[] = [
  { id: "prusa-mini", name: "Prusa Mini / A1 Mini", width: 180, depth: 180 },
  { id: "ender-3", name: "Ender 3", width: 220, depth: 220 },
  { id: "235x235", name: "235×235 (Ender 3 V2 / S1)", width: 235, depth: 235 },
  { id: "anycubic-vyper", name: "Anycubic Vyper", width: 245, depth: 245 },
  { id: "prusa-mk", name: "Prusa MK3 / MK4", width: 250, depth: 210 },
  { id: "bambu-256", name: "Bambu Lab", width: 256, depth: 256 },
  { id: "300x300", name: "300×300 Bed", width: 300, depth: 300 },
  { id: "voron-350", name: "Voron 2.4 (350)", width: 350, depth: 350 },
] as const;

export const LAYER_HEIGHT_PRESETS = [0.16, 0.2, 0.24, 0.28] as const;

export const DEFAULT_LAYER_HEIGHT = 0.2;
export const DEFAULT_MARGIN = 0;

export interface TestSheetConfig {
  width: number;
  depth: number;
  margin?: number;
  height?: number;
}

export interface EffectiveSheetDimensions {
  width: number;
  depth: number;
  height: number;
}

export type SheetValidationResult =
  | { valid: true; dimensions: EffectiveSheetDimensions }
  | { valid: false; error: string };

export interface GeneratedStlResult {
  data: Uint8Array;
  filename: string;
  dimensions: EffectiveSheetDimensions;
}

type Vec3 = readonly [number, number, number];

interface TriangleSpec {
  normal: Vec3;
  vertices: readonly [Vec3, Vec3, Vec3];
}

const STL_HEADER_BYTES = 80;
const STL_TRIANGLE_COUNT = 12;
const STL_TRIANGLE_BYTES = 50;
const STL_TOTAL_BYTES =
  STL_HEADER_BYTES + 4 + STL_TRIANGLE_COUNT * STL_TRIANGLE_BYTES;
const STL_HEADER_TEXT = "Klipper Bed Mesh Editor - Bed Level Test Sheet (mm)";

function roundDimension(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Validate test sheet dimensions and compute effective sheet size after margin.
 */
export function validateTestSheetConfig(
  config: TestSheetConfig,
): SheetValidationResult {
  const {
    width,
    depth,
    margin = DEFAULT_MARGIN,
    height = DEFAULT_LAYER_HEIGHT,
  } = config;

  if (!Number.isFinite(width) || width <= 0) {
    return { valid: false, error: "Bed width must be greater than 0 mm." };
  }
  if (!Number.isFinite(depth) || depth <= 0) {
    return { valid: false, error: "Bed depth must be greater than 0 mm." };
  }
  if (!Number.isFinite(margin) || margin < 0) {
    return { valid: false, error: "Edge margin must be 0 mm or greater." };
  }
  if (!Number.isFinite(height) || height <= 0) {
    return { valid: false, error: "Layer height must be greater than 0 mm." };
  }

  const effectiveWidth = roundDimension(width - 2 * margin);
  if (effectiveWidth <= 0) {
    return {
      valid: false,
      error:
        "Edge margin is too large for the bed width (2 × margin must be less than width).",
    };
  }

  const effectiveDepth = roundDimension(depth - 2 * margin);
  if (effectiveDepth <= 0) {
    return {
      valid: false,
      error:
        "Edge margin is too large for the bed depth (2 × margin must be less than depth).",
    };
  }

  const effectiveHeight = roundDimension(height);
  if (
    Math.fround(effectiveWidth) <= 0 ||
    Math.fround(effectiveDepth) <= 0 ||
    Math.fround(effectiveHeight) <= 0
  ) {
    return {
      valid: false,
      error: "Dimensions are too small to represent in binary STL.",
    };
  }

  return {
    valid: true,
    dimensions: {
      width: effectiveWidth,
      depth: effectiveDepth,
      height: effectiveHeight,
    },
  };
}

/**
 * Extract printable span dimensions from a parsed Klipper [bed_mesh].
 */
export function getMeshBoundsDimensions(
  mesh: BedMesh | null | undefined,
): { width: number; depth: number } | null {
  if (!mesh) return null;

  const width = roundDimension(mesh.maxX - mesh.minX);
  const depth = roundDimension(mesh.maxY - mesh.minY);

  if (
    !Number.isFinite(width) ||
    !Number.isFinite(depth) ||
    width <= 0 ||
    depth <= 0
  ) {
    return null;
  }

  return { width, depth };
}

export function formatDimension(value: number, minDecimals = 0): string {
  const rounded = roundDimension(value);
  if (Number.isInteger(rounded) && minDecimals === 0) {
    return String(rounded);
  }
  const fixed = rounded.toFixed(4);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
  if (minDecimals <= 0) {
    return trimmed;
  }
  const dotIndex = trimmed.indexOf(".");
  if (dotIndex === -1) {
    return `${trimmed}.${"0".repeat(minDecimals)}`;
  }
  const existingDecimals = trimmed.length - dotIndex - 1;
  if (existingDecimals >= minDecimals) {
    return trimmed;
  }
  return `${trimmed}${"0".repeat(minDecimals - existingDecimals)}`;
}

/**
 * Format download filename reflecting effective sheet dimensions.
 */
export function formatStlFilename(
  dimensions: EffectiveSheetDimensions,
): string {
  const w = formatDimension(dimensions.width, 0);
  const d = formatDimension(dimensions.depth, 0);
  const h = formatDimension(dimensions.height, 2);
  return `bed-level-test-${w}x${d}x${h}.stl`;
}

/**
 * Build a watertight, manifold binary STL for an axis-aligned rectangular slab
 * centered in X/Y around (0, 0) and resting on Z = 0..height.
 */
export function generateTestSheetStl(
  config: TestSheetConfig,
): GeneratedStlResult {
  const validation = validateTestSheetConfig(config);
  if (!validation.valid) {
    throw new Error(validation.error);
  }

  const { dimensions } = validation;
  const { width, depth, height } = dimensions;

  const x0 = -width / 2;
  const x1 = width / 2;
  const y0 = -depth / 2;
  const y1 = depth / 2;
  const z0 = 0;
  const z1 = height;

  // 8 corners of the rectangular slab
  const p000: Vec3 = [x0, y0, z0];
  const p100: Vec3 = [x1, y0, z0];
  const p110: Vec3 = [x1, y1, z0];
  const p010: Vec3 = [x0, y1, z0];
  const p001: Vec3 = [x0, y0, z1];
  const p101: Vec3 = [x1, y0, z1];
  const p111: Vec3 = [x1, y1, z1];
  const p011: Vec3 = [x0, y1, z1];

  // 12 triangles (2 per face) with outward normals and right-hand rule CCW winding
  const triangles: readonly TriangleSpec[] = [
    // Bottom face (z = 0, normal -Z)
    { normal: [0, 0, -1], vertices: [p000, p010, p110] },
    { normal: [0, 0, -1], vertices: [p000, p110, p100] },
    // Top face (z = height, normal +Z)
    { normal: [0, 0, 1], vertices: [p001, p101, p111] },
    { normal: [0, 0, 1], vertices: [p001, p111, p011] },
    // Front face (y = y0, normal -Y)
    { normal: [0, -1, 0], vertices: [p000, p100, p101] },
    { normal: [0, -1, 0], vertices: [p000, p101, p001] },
    // Back face (y = y1, normal +Y)
    { normal: [0, 1, 0], vertices: [p010, p111, p110] },
    { normal: [0, 1, 0], vertices: [p010, p011, p111] },
    // Left face (x = x0, normal -X)
    { normal: [-1, 0, 0], vertices: [p000, p001, p011] },
    { normal: [-1, 0, 0], vertices: [p000, p011, p010] },
    // Right face (x = x1, normal +X)
    { normal: [1, 0, 0], vertices: [p100, p110, p111] },
    { normal: [1, 0, 0], vertices: [p100, p111, p101] },
  ];

  const buffer = new ArrayBuffer(STL_TOTAL_BYTES);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // 80-byte binary STL header (must not start with "solid")
  for (let i = 0; i < STL_HEADER_TEXT.length && i < STL_HEADER_BYTES; i++) {
    bytes[i] = STL_HEADER_TEXT.charCodeAt(i);
  }

  // uint32 triangle count (little-endian)
  view.setUint32(STL_HEADER_BYTES, STL_TRIANGLE_COUNT, true);

  let offset = STL_HEADER_BYTES + 4;
  for (const tri of triangles) {
    // Outward normal
    view.setFloat32(offset, tri.normal[0], true);
    view.setFloat32(offset + 4, tri.normal[1], true);
    view.setFloat32(offset + 8, tri.normal[2], true);
    offset += 12;

    // 3 vertices
    for (const vertex of tri.vertices) {
      view.setFloat32(offset, vertex[0], true);
      view.setFloat32(offset + 4, vertex[1], true);
      view.setFloat32(offset + 8, vertex[2], true);
      offset += 12;
    }

    // uint16 attribute byte count = 0
    view.setUint16(offset, 0, true);
    offset += 2;
  }

  return {
    data: bytes,
    filename: formatStlFilename(dimensions),
    dimensions,
  };
}

/**
 * Trigger a browser file download for generated STL bytes.
 */
export function downloadStlFile(data: Uint8Array, filename: string): void {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const blob = new Blob([copy.buffer], { type: "model/stl" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
