import { describe, expect, it } from "bun:test";
import { parseMesh } from "@/utils/meshParser";
import {
  BED_PRESETS,
  formatStlFilename,
  generateTestSheetStl,
  getMeshBoundsDimensions,
  validateTestSheetConfig,
} from "@/utils/stlGenerator";

interface ParsedTriangle {
  normal: [number, number, number];
  vertices: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
  attributeByteCount: number;
}

function parseBinaryStl(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const headerBytes = data.slice(0, 80);
  const headerText = new TextDecoder()
    .decode(headerBytes)
    .replace(/\0+$/, "");
  const triangleCount = view.getUint32(80, true);

  const triangles: ParsedTriangle[] = [];
  let offset = 84;
  for (let i = 0; i < triangleCount; i++) {
    const normal: [number, number, number] = [
      view.getFloat32(offset, true),
      view.getFloat32(offset + 4, true),
      view.getFloat32(offset + 8, true),
    ];
    const v1: [number, number, number] = [
      view.getFloat32(offset + 12, true),
      view.getFloat32(offset + 16, true),
      view.getFloat32(offset + 20, true),
    ];
    const v2: [number, number, number] = [
      view.getFloat32(offset + 24, true),
      view.getFloat32(offset + 28, true),
      view.getFloat32(offset + 32, true),
    ];
    const v3: [number, number, number] = [
      view.getFloat32(offset + 36, true),
      view.getFloat32(offset + 40, true),
      view.getFloat32(offset + 44, true),
    ];
    const attributeByteCount = view.getUint16(offset + 48, true);
    triangles.push({ normal, vertices: [v1, v2, v3], attributeByteCount });
    offset += 50;
  }

  return { headerText, triangleCount, triangles };
}

function cross(
  a: [number, number, number],
  b: [number, number, number],
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot(
  a: [number, number, number],
  b: [number, number, number],
): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sub(
  a: [number, number, number],
  b: [number, number, number],
): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

describe("stlGenerator", () => {
  it("generates a valid 684-byte binary STL with 12 triangles", () => {
    const result = generateTestSheetStl({
      width: 220,
      depth: 220,
      height: 0.2,
    });

    expect(result.data.byteLength).toBe(84 + 12 * 50);
    expect(result.data.byteLength).toBe(684);
    expect(result.filename).toBe("bed-level-test-220x220x0.20.stl");

    const parsed = parseBinaryStl(result.data);
    expect(parsed.headerText.toLowerCase().startsWith("solid")).toBe(false);
    expect(parsed.triangleCount).toBe(12);
    expect(parsed.triangles).toHaveLength(12);
    for (const tri of parsed.triangles) {
      expect(tri.attributeByteCount).toBe(0);
    }
  });

  it("produces watertight manifold geometry with outward normals, right-hand winding, and positive volume", () => {
    const width = 250;
    const depth = 210;
    const height = 0.24;

    const { data } = generateTestSheetStl({ width, depth, height });
    const { triangles } = parseBinaryStl(data);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    const uniqueVertices = new Set<string>();
    const directedEdges = new Map<string, number>();
    let signedVolume6 = 0;

    const center: [number, number, number] = [0, 0, height / 2];

    for (const tri of triangles) {
      const [v1, v2, v3] = tri.vertices;

      for (const v of tri.vertices) {
        minX = Math.min(minX, v[0]);
        maxX = Math.max(maxX, v[0]);
        minY = Math.min(minY, v[1]);
        maxY = Math.max(maxY, v[1]);
        minZ = Math.min(minZ, v[2]);
        maxZ = Math.max(maxZ, v[2]);
        uniqueVertices.add(`${v[0]},${v[1]},${v[2]}`);
      }

      // Check right-hand rule normal orientation
      const geometricCross = cross(sub(v2, v1), sub(v3, v1));
      const mag = Math.hypot(...geometricCross);
      expect(mag).toBeGreaterThan(0);

      const unitGeometric: [number, number, number] = [
        geometricCross[0] / mag,
        geometricCross[1] / mag,
        geometricCross[2] / mag,
      ];
      expect(dot(unitGeometric, tri.normal)).toBeCloseTo(1, 5);

      // Check normal points outward relative to slab center
      const centroid: [number, number, number] = [
        (v1[0] + v2[0] + v3[0]) / 3,
        (v1[1] + v2[1] + v3[1]) / 3,
        (v1[2] + v2[2] + v3[2]) / 3,
      ];
      expect(dot(tri.normal, sub(centroid, center))).toBeGreaterThan(0);

      // Record directed half-edges
      const edges: Array<[typeof v1, typeof v1]> = [
        [v1, v2],
        [v2, v3],
        [v3, v1],
      ];
      for (const [a, b] of edges) {
        const key = `${a.join(",")}->${b.join(",")}`;
        directedEdges.set(key, (directedEdges.get(key) ?? 0) + 1);
      }

      // Signed volume contribution
      signedVolume6 += dot(v1, cross(v2, v3));
    }

    // Bounding box matches centered X/Y and Z=[0, height]
    expect(minX).toBeCloseTo(-width / 2, 4);
    expect(maxX).toBeCloseTo(width / 2, 4);
    expect(minY).toBeCloseTo(-depth / 2, 4);
    expect(maxY).toBeCloseTo(depth / 2, 4);
    expect(minZ).toBeCloseTo(0, 5);
    expect(maxZ).toBeCloseTo(height, 5);

    // 8 vertices, 18 undirected edges (36 directed half-edges), 12 faces -> Euler = 2
    expect(uniqueVertices.size).toBe(8);
    expect(directedEdges.size).toBe(36);

    // Every directed edge has an exact opposite twin edge -> closed 2-manifold
    for (const [edgeKey, count] of directedEdges.entries()) {
      expect(count).toBe(1);
      const [a, b] = edgeKey.split("->");
      expect(directedEdges.get(`${b}->${a}`)).toBe(1);
    }

    const volume = signedVolume6 / 6;
    expect(volume).toBeGreaterThan(0);
    expect(volume).toBeCloseTo(width * depth * height, 1);
  });

  it("includes all standard printer bed presets and generates valid STLs for each", () => {
    const requiredSizes = [
      "180x180",
      "220x220",
      "235x235",
      "245x245",
      "250x210",
      "256x256",
      "300x300",
      "350x350",
    ];
    const presetSizes = BED_PRESETS.map((p) => `${p.width}x${p.depth}`);
    for (const size of requiredSizes) {
      expect(presetSizes).toContain(size);
    }

    for (const preset of BED_PRESETS) {
      const stl = generateTestSheetStl({
        width: preset.width,
        depth: preset.depth,
      });
      expect(stl.data.byteLength).toBe(684);
      expect(stl.filename).toBe(
        `bed-level-test-${preset.width}x${preset.depth}x0.20.stl`,
      );
    }
  });

  it("applies edge margin per side and updates effective dimensions and filename", () => {
    const result = generateTestSheetStl({
      width: 220,
      depth: 220,
      margin: 5,
      height: 0.16,
    });

    expect(result.dimensions).toEqual({
      width: 210,
      depth: 210,
      height: 0.16,
    });
    expect(result.filename).toBe("bed-level-test-210x210x0.16.stl");

    const parsed = parseBinaryStl(result.data);
    const xs = parsed.triangles.flatMap((t) => t.vertices.map((v) => v[0]));
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(210, 4);
  });

  it("formats filenames cleanly for integer and fractional dimensions", () => {
    expect(
      formatStlFilename({ width: 220, depth: 220, height: 0.2 }),
    ).toBe("bed-level-test-220x220x0.20.stl");
    expect(
      formatStlFilename({ width: 215.5, depth: 205.25, height: 0.28 }),
    ).toBe("bed-level-test-215.5x205.25x0.28.stl");
    expect(
      formatStlFilename({ width: 235, depth: 235, height: 0.125 }),
    ).toBe("bed-level-test-235x235x0.125.stl");
  });

  it("extracts effective bounds from a parsed Klipper bed_mesh", () => {
    const sample = `#*# [bed_mesh default]
#*# version = 1
#*# points =
#*# \t-0.100000, -0.050000
#*# \t0.020000, 0.040000
#*# x_count = 2
#*# y_count = 2
#*# min_x = 5.0
#*# max_x = 240.0
#*# min_y = 10.0
#*# max_y = 225.0`;

    const mesh = parseMesh(sample);
    expect(getMeshBoundsDimensions(mesh)).toEqual({ width: 235, depth: 215 });
    expect(getMeshBoundsDimensions(null)).toBeNull();
    expect(
      getMeshBoundsDimensions(
        mesh ? { ...mesh, minX: 100, maxX: 100 } : null,
      ),
    ).toBeNull();
    expect(
      getMeshBoundsDimensions(
        mesh ? { ...mesh, minY: 200, maxY: 50 } : null,
      ),
    ).toBeNull();
  });

  it("rejects invalid dimensions, margins, and layer heights", () => {
    expect(validateTestSheetConfig({ width: 0, depth: 220 }).valid).toBe(false);
    expect(validateTestSheetConfig({ width: 220, depth: -10 }).valid).toBe(
      false,
    );
    expect(
      validateTestSheetConfig({ width: 220, depth: 220, height: 0 }).valid,
    ).toBe(false);
    expect(
      validateTestSheetConfig({ width: 220, depth: 220, margin: -1 }).valid,
    ).toBe(false);
    expect(
      validateTestSheetConfig({ width: 220, depth: 220, margin: 110 }).valid,
    ).toBe(false);
    expect(
      validateTestSheetConfig({ width: 220, depth: 180, margin: 95 }).valid,
    ).toBe(false);
    expect(validateTestSheetConfig({ width: NaN, depth: 220 }).valid).toBe(
      false,
    );
    expect(
      validateTestSheetConfig({ width: 220, depth: Infinity }).valid,
    ).toBe(false);

    expect(() =>
      generateTestSheetStl({ width: 100, depth: 100, margin: 50 }),
    ).toThrow();
  });
});
