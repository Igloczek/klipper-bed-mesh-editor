import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultZones, generateLayout, latinSquare, offsetCode, parsePatchName, patchName, validateLayout } from "@/core/ladder/layout";
import { LADDER_FRAME_SETTINGS, LADDER_PATCH_SETTINGS, LADDER_PROJECT_SETTINGS, SEAM_FROM_CORNER, frameMeshData, frameSeamSpots, frameSettings, ladder3mf, ladderObjectOrder, patchMeshData, unzipStore } from "@/core/ladder/threemf";
import type { Rect } from "@/core/ladder/layout";

/** Exact area of a union of axis-aligned rects (coordinate compression). */
function unionArea(rs: Rect[]): number {
  const xs = [...new Set(rs.flatMap((r) => [r.x0, r.x1]))].sort((a, b) => a - b);
  const ys = [...new Set(rs.flatMap((r) => [r.y0, r.y1]))].sort((a, b) => a - b);
  let a = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    for (let j = 0; j + 1 < ys.length; j++) {
      const cx = (xs[i] + xs[i + 1]) / 2;
      const cy = (ys[j] + ys[j + 1]) / 2;
      if (rs.some((r) => cx > r.x0 && cx < r.x1 && cy > r.y0 && cy < r.y1)) a += (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
    }
  }
  return a;
}
const area = (r: Rect) => (r.x1 - r.x0) * (r.y1 - r.y0);
const overlaps = (a: Rect, b: Rect) => a.x0 < b.x1 - 1e-9 && a.x1 > b.x0 + 1e-9 && a.y0 < b.y1 - 1e-9 && a.y1 > b.y0 + 1e-9;
const contains = (rs: Rect[], x: number, y: number) => rs.some((r) => x >= r.x0 - 1e-9 && x <= r.x1 + 1e-9 && y >= r.y0 - 1e-9 && y <= r.y1 + 1e-9);

describe("ladder naming", () => {
  it("encodes zone, patch position and offset", () => {
    expect(patchName(1, 2, 3, 0, 0.04)).toBe("L_z1_2_r3c0_p04");
    expect(patchName(3, 4, 0, 4, -0.08)).toBe("L_z3_4_r0c4_m08");
    expect(patchName(0, 0, 0, 0, 0)).toBe("L_z0_0_r0c0_p00");
    expect(offsetCode(-0.025)).toBe("m025");
    expect(offsetCode(0.1)).toBe("p10");
    expect(offsetCode(0.2)).toBe("p20");
    expect(offsetCode(0.005)).toBe("p005");
  });
  it("round-trips", () => {
    for (const o of [-0.2, -0.125, -0.08, -0.025, -0.005, 0, 0.005, 0.03, 0.04, 0.1, 0.15, 0.2]) {
      expect(parsePatchName(patchName(5, 11, 2, 7, o))).toEqual({ zx: 5, zy: 11, i: 2, j: 7, offset: o });
    }
    expect(parsePatchName("Cube")).toBeNull();
    expect(parsePatchName("L_z1_2_r0c0_x04")).toBeNull();
  });
});

describe("Latin squares", () => {
  it("every offset once per row and column, for every zone and N", () => {
    for (const n of [2, 3, 4, 5, 6, 7]) {
      for (let z = 0; z < 20; z++) {
        const sq = latinSquare(n, z);
        for (let i = 0; i < n; i++) {
          expect(new Set(sq[i]).size).toBe(n);
          expect(new Set(sq.map((row) => row[i])).size).toBe(n);
        }
      }
    }
  });
  it("differs between zones (no offset always at the same position)", () => {
    const squares = Array.from({ length: 16 }, (_, z) => JSON.stringify(latinSquare(5, z)));
    expect(new Set(squares).size).toBeGreaterThanOrEqual(12);
    // Every offset visits more than one position (i, j) across zones.
    for (let k = 0; k < 5; k++) {
      const pos = new Set<string>();
      for (let z = 0; z < 16; z++) latinSquare(5, z).forEach((row, i) => row.forEach((v, j) => v === k && pos.add(`${i},${j}`)));
      expect(pos.size).toBeGreaterThan(10);
    }
  });
});

describe("ladder layout without the frame (v1.1 geometry: 4×4 zones of 5×5 patches)", () => {
  const V11 = { zonesX: 4, zonesY: 4, offsets: [-0.08, -0.04, 0, 0.04, 0.08], frame: false, margin: 0.5 };
  const l = generateLayout({ bedX: 245, bedY: 245, ...V11 });
  it("covers the bed with touching patches in square zones", () => {
    expect(l.patches.length).toBe(400);
    expect(l.patch).toBe(12.2);
    expect(new Set(l.patches.map((s) => s.name)).size).toBe(400);
    expect(l.sheet).toEqual({ x0: 0.5, y0: 0.5, x1: 244.5, y1: 244.5 });
    for (const s of l.patches) {
      expect(parsePatchName(s.name)).toEqual({ zx: s.zx, zy: s.zy, i: s.i, j: s.j, offset: s.offset });
      const z = l.zones[s.zy * 4 + s.zx];
      expect(z.square[s.i][s.j]).toBe(s.k);
      expect(s.rect.x0).toBeGreaterThanOrEqual(z.rect.x0);
      expect(s.rect.x1).toBeLessThanOrEqual(z.rect.x1);
    }
    // patches inside a zone touch, and so do zones (gap 0): the ladder is one solid sheet
    const a = l.patches.find((s) => s.zx === 1 && s.zy === 1 && s.i === 2 && s.j === 2)!;
    const b = l.patches.find((s) => s.zx === 1 && s.zy === 1 && s.i === 2 && s.j === 3)!;
    expect(b.rect.x0).toBe(a.rect.x1);
    expect(l.zones[1].rect.x0).toBe(l.zones[0].rect.x1);
    expect(l.zones[4].rect.y0).toBe(l.zones[0].rect.y1);
  });
  it("non-square bed: one centred block, the spare room goes to the margins (never between zones)", () => {
    const p = generateLayout({ bedX: 250, bedY: 210, ...V11 });
    expect(p.patch).toBe(10.45);
    for (let zx = 1; zx < 4; zx++) expect(p.zones[zx].rect.x0).toBe(p.zones[zx - 1].rect.x1);
    expect(p.sheet.x1 - p.sheet.x0).toBeCloseTo(4 * 5 * 10.45, 6);
    expect((p.sheet.x0 + p.sheet.x1) / 2).toBeCloseTo(125, 6);
    expect((p.sheet.y0 + p.sheet.y1) / 2).toBeCloseTo(105, 6);
  });
  it("balances every offset over each zone: mean patch position of each offset = zone centre", () => {
    for (const z of l.zones) {
      for (const o of l.params.offsets) {
        const ps = l.patches.filter((p) => p.zx === z.zx && p.zy === z.zy && p.offset === o);
        expect(ps.length).toBe(5);
        expect(ps.reduce((a, p) => a + p.j, 0) / 5).toBe(2);
        expect(ps.reduce((a, p) => a + p.i, 0) / 5).toBe(2);
      }
    }
  });
  it("has an orientation fiducial: an empty, non-square hole near the front-left, inside the sheet", () => {
    const f = l.fiducial;
    expect(f.y1 - f.y0).not.toBeCloseTo(f.x1 - f.x0, 1);
    expect(f.x0).toBeGreaterThan(l.sheet.x0);
    expect(f.y1).toBe(l.zones[0].rect.y1);
    for (const s of l.patches) {
      const overlap = s.rect.x0 < f.x1 && s.rect.x1 > f.x0 && s.rect.y0 < f.y1 && s.rect.y1 > f.y0;
      expect(overlap).toBe(false);
    }
  });
  it("is configurable (zones, order, offsets, patch size)", () => {
    const c = generateLayout({ bedX: 300, bedY: 220, zonesX: 3, zonesY: 2, offsets: [0.06, -0.06, 0], patchSize: 15, gap: 2, margin: 2, layerHeight: 0.25, frame: false });
    expect(c.patches.length).toBe(3 * 2 * 9);
    expect(c.params.offsets).toEqual([-0.06, 0, 0.06]);
    expect(c.patch).toBe(15);
    expect(c.sheet).toEqual({ x0: 80.5, y0: 64, x1: 219.5, y1: 156 });
    expect(c.zones[1].rect.x0 - c.zones[0].rect.x1).toBeCloseTo(2, 6);
  });
  it("fits zone counts to the bed and needs at least 2×2 zones (fiducial off-centre, inside the sheet)", () => {
    // ~80 mm zones (v1.3: fewer, larger patches print much faster).
    expect(defaultZones(245, 245)).toEqual({ zonesX: 3, zonesY: 3 });
    expect(defaultZones(300, 200)).toEqual({ zonesX: 4, zonesY: 2 });
    expect(defaultZones(100, 100)).toEqual({ zonesX: 2, zonesY: 2 });
    expect(() => generateLayout({ bedX: 245, bedY: 245, zonesX: 1 })).toThrow(/zonesX/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, zonesY: 1 })).toThrow(/zonesY/);
  });
  it("rejects bad parameters", () => {
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [-0.25, 0, 0.1] })).toThrow(/0.2/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [0, 0] })).toThrow(/Duplicate/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [0.0005, 0.04] })).toThrow(/0.001/);
    expect(() => generateLayout({ bedX: 100, bedY: 245, zonesX: 4, offsets: V11.offsets })).toThrow(/min 6 mm/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, patchSize: 21 })).toThrow(/do not fit/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, zonesX: 0 })).toThrow(/zonesX/);
  });
  it("validateLayout accepts its own output (any key order) and rejects edits", () => {
    expect(validateLayout(JSON.parse(JSON.stringify(l)))).toEqual(l);
    const { patches, ...rest } = l;
    const reordered = JSON.parse(JSON.stringify({ patches, ...rest }));
    expect(validateLayout(reordered)).toEqual(l);
    const bad = JSON.parse(JSON.stringify(l));
    bad.patches[3].offset = 0.5;
    expect(() => validateLayout(bad)).toThrow(/does not match/);
    expect(() => validateLayout({ kind: "x" })).toThrow(/Not a ladder layout/);
    expect(() => validateLayout({ ...l, version: 3 })).toThrow(/version/);
    expect(() => validateLayout({ ...l, params: { ...l.params, foo: "x" } })).toThrow(/Unknown ladder parameter/);
  });
});

describe("ladder layout with the binding frame (default)", () => {
  // v1.2 geometry (4×4 zones of 5×5 patches, 0.9 mm strips, 1.8 mm ribs): the frame's invariants hold for any widths.
  const V12 = { zonesX: 4, zonesY: 4, offsets: [-0.08, -0.04, 0, 0.04, 0.08], strip: 0.9, rib: 1.8, margin: 0.5, bandCut: 0 };
  const l = generateLayout({ bedX: 245, bedY: 245, ...V12 });
  const f = l.frame!;
  const { strip, rib, band } = l.params;
  it("default zone counts always fit, with and without the frame (small beds get fewer zones)", () => {
    for (const frame of [true, false]) {
      for (const [x, y] of [[100, 100], [120, 120], [150, 150], [180, 180], [200, 200], [220, 220], [245, 245], [300, 180], [350, 350], [500, 500]]) {
        const z = defaultZones(x, y, { frame });
        expect(() => generateLayout({ bedX: x, bedY: y, frame, ...z })).not.toThrow();
      }
    }
    expect(defaultZones(245, 245)).toEqual({ zonesX: 3, zonesY: 3 });
    expect(defaultZones(180, 180)).toEqual({ zonesX: 2, zonesY: 2 });
    expect(defaultZones(300, 300)).toEqual({ zonesX: 4, zonesY: 4 });
  });
  it("refuses offsets the frame's second layer would not clear, and patches too small for the ribs", () => {
    // Layer 2 at 2 × 0.2 = 0.4 must stay 0.1 above the highest patch top (0.2 + offset).
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, 0, 0.12] })).toThrow(/highest offset/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, 0, 0.1] })).not.toThrow();
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [-0.1, 0, 0.12], frame: false })).not.toThrow();
    expect(() => generateLayout({ bedX: 245, bedY: 245, layerHeight: 0.12, offsets: [-0.04, 0, 0.04] })).toThrow(/highest offset/);
    // Clear interior (patch − rib) at least 7 mm.
    expect(() => generateLayout({ bedX: 245, bedY: 245, ...V12, patchSize: 8.5 })).toThrow(/clear of/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, ...V12, patchSize: 8.8 })).not.toThrow();
    expect(() => generateLayout({ bedX: 245, bedY: 245, patchSize: 8.1 })).toThrow(/clear of/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, patchSize: 8.2 })).not.toThrow();
  });
  it("v1.5.3 defaults: 3×3 zones of 4×4 patches on a 245 mm bed, 0.4 mm strips, 1.2 mm ribs (0.4 mm on each patch edge), 5 mm margin, 6.5 mm cut band", () => {
    const d = generateLayout({ bedX: 245, bedY: 245 });
    expect(d.params).toMatchObject({ zonesX: 3, zonesY: 3, offsets: [-0.06, -0.02, 0.02, 0.06], strip: 0.4, rib: 1.2, band: 6.5, frame: true, margin: 5, bandCut: 0.8 });
    expect(d.patches.length).toBe(144);
    expect(d.patch).toBe(18.5);
    expect(d.sheet).toEqual({ x0: 5, y0: 5, x1: 240, y1: 240 });
    // v1.3 geometry with the old margin and a continuous band.
    expect(generateLayout({ bedX: 245, bedY: 245, margin: 0.5, bandCut: 0, band: 3.5 }).patch).toBe(19.75);
    expect((d.params.rib - d.params.strip) / 2).toBeCloseTo(0.4, 9);
    expect(d.patch - d.params.rib).toBeGreaterThan(17);
  });
  it("is on by default: band around the block, patches sized to leave room for it", () => {
    expect(generateLayout({ bedX: 245, bedY: 245 }).params.frame).toBe(true);
    expect(l.params.frame).toBe(true);
    expect(f.name).toBe("L_frame");
    expect(l.patches.length).toBe(400);
    expect(l.patch).toBe(11.55);
    expect(l.sheet).toEqual({ x0: 0.5, y0: 0.5, x1: 244.5, y1: 244.5 });
    expect(l.block).toEqual({ x0: 0.5 + band, y0: 0.5 + band, x1: 244.5 - band, y1: 244.5 - band });
    expect(f.height).toBeCloseTo(2 * l.params.layerHeight, 9);
  });
  it("layer 1: patches + strips + band tile the whole sheet without overlap (only the fiducial is empty)", () => {
    for (const p of l.patches) for (const r of f.layer1) expect(overlaps(p.rect, r)).toBe(false);
    const a1 = unionArea(f.layer1);
    const ap = l.patches.reduce((s, p) => s + area(p.rect), 0);
    expect(a1 + ap + area(l.fiducial)).toBeCloseTo(area(l.sheet), 3);
    // Neighbouring patches are one strip apart and touch it.
    const a = l.patches.find((s) => s.zx === 1 && s.zy === 1 && s.i === 2 && s.j === 4)!;
    const b = l.patches.find((s) => s.zx === 2 && s.zy === 1 && s.i === 2 && s.j === 0)!;
    expect(b.rect.x0 - a.rect.x1).toBeCloseTo(strip, 6);
    expect(contains(f.layer1, (a.rect.x1 + b.rect.x0) / 2, (a.rect.y0 + a.rect.y1) / 2)).toBe(true);
  });
  it("layer 2: band and ribs over every seam, lying on both patches' edges; the clear interior is untouched", () => {
    // layer 1 is inside layer 2 (every rib stands on its strip: no bridge over air)
    expect(unionArea([...f.layer1, ...f.layer2])).toBeCloseTo(unionArea(f.layer2), 3);
    for (const p of l.patches) {
      for (const r of f.layer2) expect(overlaps(p.clear, r)).toBe(false);
      expect(p.clear.x1 - p.clear.x0).toBeCloseTo(l.patch - rib, 6);
      // Every edge of the printed patch is covered by layer 2 (bonded), over a band of (rib - strip)/2.
      const mx = (p.rect.x0 + p.rect.x1) / 2;
      const my = (p.rect.y0 + p.rect.y1) / 2;
      for (const [x, y] of [[p.rect.x0 + 0.01, my], [p.rect.x1 - 0.01, my], [mx, p.rect.y0 + 0.01]]) expect(contains(f.layer2, x, y)).toBe(true);
    }
    expect(l.patch - rib).toBeGreaterThanOrEqual(9.5);
  });
  it("keeps the fiducial: an empty hole inside the sheet, not covered by the frame", () => {
    const fd = l.fiducial;
    expect(fd.x0).toBeGreaterThan(l.block.x0);
    for (const r of f.layer1) expect(overlaps(fd, r)).toBe(false);
    for (const p of l.patches) expect(overlaps(p.rect, fd)).toBe(false);
    // The ribs only reach (rib - strip)/2 into it; its middle stays open.
    const mid = { x: (fd.x0 + fd.x1) / 2, y: (fd.y0 + fd.y1) / 2 };
    expect(contains(f.layer2, mid.x, mid.y)).toBe(false);
  });
  it("rejects a frame with gaps between zones or ribs no wider than the strips", () => {
    expect(() => generateLayout({ bedX: 245, bedY: 245, gap: 1 })).toThrow(/gap must be 0/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, strip: 1.2, rib: 1.4 })).toThrow(/rib/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, frame: "yes" as unknown as boolean })).toThrow(/frame/);
  });
  it("frame mesh is closed and consistently oriented; its volume is layer height × (layer-1 + layer-2 area)", () => {
    const { verts, tris } = frameMeshData(f, l.params.layerHeight);
    const edges = new Map<string, number>();
    let vol = 0;
    for (const [a, b, c] of tris) {
      for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.set(`${p},${q}`, (edges.get(`${p},${q}`) ?? 0) + 1);
      const [A, B, C] = [verts[a], verts[b], verts[c]];
      vol += (A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0])) / 6;
    }
    for (const [k, n] of edges) {
      const [p, q] = k.split(",");
      expect(n).toBe(1);
      expect(edges.get(`${q},${p}`)).toBe(1);
    }
    expect(vol).toBeCloseTo(l.params.layerHeight * (unionArea(f.layer1) + unionArea(f.layer2)), 1);
    expect(Math.min(...verts.map((v) => v[2]))).toBe(0);
    expect(Math.max(...verts.map((v) => v[2]))).toBeCloseTo(f.height, 9);
  });
  const closed = (verts: [number, number, number][], tris: [number, number, number][]) => {
    const edges = new Map<string, number>();
    let vol = 0;
    for (const [a, b, c] of tris) {
      for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.set(`${p},${q}`, (edges.get(`${p},${q}`) ?? 0) + 1);
      const [A, B, C] = [verts[a], verts[b], verts[c]];
      vol += (A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0])) / 6;
    }
    for (const [k, n] of edges) {
      const [p, q] = k.split(",");
      expect(n).toBe(1);
      expect(edges.get(`${q},${p}`)).toBe(1);
    }
    return vol;
  };
  it("v1.5.3 patch mesh: closed box with a 1 mm seam enforcer on the front face, SEAM_FROM_CORNER from the right corner", () => {
    const p = l.patches[5];
    const { verts, tris } = patchMeshData(p.rect, l.params.layerHeight);
    const vol = closed(verts, tris.map((t) => t.v));
    expect(vol).toBeCloseTo((p.rect.x1 - p.rect.x0) * (p.rect.y1 - p.rect.y0) * l.params.layerHeight, 6);
    // No degenerate triangle (a cap fan from a corner on the split front edge had four).
    for (const t of tris) {
      const [A, B, C] = t.v.map((i) => verts[i]);
      const cr = [(B[1] - A[1]) * (C[2] - A[2]) - (B[2] - A[2]) * (C[1] - A[1]), (B[2] - A[2]) * (C[0] - A[0]) - (B[0] - A[0]) * (C[2] - A[2]), (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])];
      expect(Math.hypot(...cr) / 2).toBeGreaterThan(1e-3);
    }
    const painted = tris.filter((t) => t.seam);
    expect(painted.length).toBe(2);
    for (const t of painted)
      for (const i of t.v) {
        expect(verts[i][1]).toBeCloseTo(p.rect.y0, 9);
        expect(Math.abs(verts[i][0] - (p.rect.x1 - SEAM_FROM_CORNER))).toBeLessThanOrEqual(0.5 + 1e-9);
      }
  });
  it("v1.5.3 frame seam spots: the mesh stays closed; painted faces are vertical, on window faces or the band's inner face, away from the nodes", () => {
    const spots = frameSeamSpots(l);
    expect(spots.length).toBeGreaterThan(l.patches.length);
    const { verts, tris, seam } = frameMeshData(f, l.params.layerHeight, spots);
    const vol = closed(verts, tris);
    expect(vol).toBeCloseTo(l.params.layerHeight * (unionArea(f.layer1) + unionArea(f.layer2)), 1);
    const seamsX = [...new Set(l.patches.flatMap((p) => [p.cell.x0, p.cell.x1]))];
    const seamsY = [...new Set(l.patches.flatMap((p) => [p.cell.y0, p.cell.y1]))];
    const painted = tris.filter((_, i) => seam[i]);
    expect(painted.length).toBeGreaterThan(2 * l.patches.length);
    // The band's inner face is painted on every side and both layers (layer 2's lies rib/2 inside the
    // block): once per band piece (one piece per side here: continuous band; one per cell when cut).
    for (const lay of [l, generateLayout({ bedX: 245, bedY: 245 })]) {
      const mesh = frameMeshData(lay.frame!, lay.params.layerHeight, frameSeamSpots(lay));
      const paintedL = mesh.tris.filter((_, i) => mesh.seam[i]);
      const h = lay.params.layerHeight;
      const h2 = lay.params.rib / 2;
      const b = lay.block;
      const pieces = lay.params.bandCut > 0 ? lay.params.zonesX * lay.params.offsets.length : 1;
      for (const [layer, inset] of [[1, 0], [2, h2]] as const) {
        const faces = [
          (v: number[]) => Math.abs(v[1] - (b.y0 + inset)) < 1e-6,
          (v: number[]) => Math.abs(v[1] - (b.y1 - inset)) < 1e-6,
          (v: number[]) => Math.abs(v[0] - (b.x0 + inset)) < 1e-6,
          (v: number[]) => Math.abs(v[0] - (b.x1 - inset)) < 1e-6,
        ];
        for (const onFace of faces) {
          const n = paintedL.filter((t) => t.every((i) => onFace(mesh.verts[i]) && mesh.verts[i][2] >= (layer - 1) * h - 1e-9 && mesh.verts[i][2] <= layer * h + 1e-9)).length;
          expect(n).toBeGreaterThanOrEqual(2 * pieces);
        }
      }
    }
    for (const t of painted) {
      const vs = t.map((i) => verts[i]);
      const vertical = vs.every((v) => Math.abs(v[0] - vs[0][0]) < 1e-9) || vs.every((v) => Math.abs(v[1] - vs[0][1]) < 1e-9);
      expect(vertical).toBe(true);
      const cx = vs.reduce((a, v) => a + v[0], 0) / 3;
      const cy = vs.reduce((a, v) => a + v[1], 0) / 3;
      // At least 3 mm from every lattice node (the nodes are where the seams cross, the block edge included).
      const node = Math.min(...seamsX.flatMap((x) => seamsY.map((y) => Math.hypot(cx - x, cy - y))));
      expect(node).toBeGreaterThanOrEqual(3);
      // And at least 3 mm from the sheet's outer edge.
      expect(Math.min(cx - l.sheet.x0, l.sheet.x1 - cx, cy - l.sheet.y0, l.sheet.y1 - cy)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("fail-safe band (v1.5.1 default): cut across on both layers, staggered", () => {
  const l = generateLayout({ bedX: 245, bedY: 245 });
  const f = l.frame!;
  const cuts = f.bandCuts!;
  const cutW = l.params.bandCut;
  const bandRects = (rs: typeof f.layer1) => rs.filter((r) => r.x0 < l.block.x0 || r.x1 > l.block.x1 || r.y0 < l.block.y0 || r.y1 > l.block.y1);
  it("one cut per patch cell on each side and layer (4 sides × 12 cells), each across the whole band", () => {
    expect(cuts.layer1.length).toBe(4 * 12);
    expect(cuts.layer2.length).toBe(4 * 12);
    for (const c of [...cuts.layer1, ...cuts.layer2]) expect(Math.min(c.x1 - c.x0, c.y1 - c.y0)).toBeCloseTo(cutW, 6);
    for (const c of cuts.layer1) {
      for (const r of f.layer1) expect(overlaps(c, r)).toBe(false);
      expect(Math.max(c.x1 - c.x0, c.y1 - c.y0)).toBeCloseTo(l.params.band, 6); // sheet edge to block edge
    }
    for (const c of cuts.layer2) for (const r of f.layer2) expect(overlaps(c, r)).toBe(false);
  });
  it("no band piece is longer than a cell + the band (the failed print: 243 mm loops)", () => {
    for (const r of [...bandRects(f.layer1), ...bandRects(f.layer2)]) {
      expect(Math.max(r.x1 - r.x0, r.y1 - r.y0)).toBeLessThanOrEqual(l.patch + l.params.band + l.params.rib / 2 + 1e-6);
    }
  });
  it("the layers overlap at every cut (one piece when peeled) and the outline keeps at least one layer everywhere", () => {
    for (const c of cuts.layer1) {
      const m = { x: (c.x0 + c.x1) / 2, y: (c.y0 + c.y1) / 2 };
      expect(contains(f.layer2, m.x, m.y)).toBe(true);
    }
    for (const c of cuts.layer2) {
      // The part of a layer-2 cut over the band (not over the outer patch edge) has layer 1 below.
      const inBand = { x0: Math.max(c.x0, l.sheet.x0), y0: Math.max(c.y0, l.sheet.y0), x1: Math.min(c.x1, l.sheet.x1), y1: Math.min(c.y1, l.sheet.y1) };
      const m = c.x1 - c.x0 < c.y1 - c.y0 ? { x: (c.x0 + c.x1) / 2, y: c.y0 < l.block.y0 ? (l.sheet.y0 + l.block.y0) / 2 : (l.block.y1 + l.sheet.y1) / 2 } : { x: c.x0 < l.block.x0 ? (l.sheet.x0 + l.block.x0) / 2 : (l.block.x1 + l.sheet.x1) / 2, y: (c.y0 + c.y1) / 2 };
      expect(contains(f.layer1, m.x, m.y)).toBe(true);
      expect(inBand.x1).toBeGreaterThan(inBand.x0);
    }
    // Layer-1 and layer-2 cuts never meet (bricks), and no cut touches a seam strip or rib.
    for (const a of cuts.layer1) for (const b of cuts.layer2) expect(overlaps(a, { x0: b.x0 - 2, y0: b.y0 - 2, x1: b.x1 + 2, y1: b.y1 + 2 })).toBe(false);
    // Every point of the band strip along each edge is printed on at least one layer.
    for (let x = l.sheet.x0 + 0.05; x < l.sheet.x1; x += 0.1) {
      for (const y of [(l.sheet.y0 + l.block.y0) / 2, (l.block.y1 + l.sheet.y1) / 2]) expect(contains(f.layer1, x, y) || contains(f.layer2, x, y)).toBe(true);
    }
  });
  it("frame mesh with the cuts is closed and consistently oriented; volume = h × (layer-1 + layer-2 area)", () => {
    const { verts, tris } = frameMeshData(f, l.params.layerHeight);
    const edges = new Map<string, number>();
    let vol = 0;
    for (const [a, b, c] of tris) {
      for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.set(`${p},${q}`, (edges.get(`${p},${q}`) ?? 0) + 1);
      const [A, B, C] = [verts[a], verts[b], verts[c]];
      vol += (A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0])) / 6;
    }
    for (const [k, n] of edges) {
      const [p, q] = k.split(",");
      expect(n).toBe(1);
      expect(edges.get(`${q},${p}`)).toBe(1);
    }
    expect(vol).toBeCloseTo(l.params.layerHeight * (unionArea(f.layer1) + unionArea(f.layer2)), 1);
  });
  it("validates; layouts from before v1.5.1 (no bandCut key) still validate as a continuous band", () => {
    expect(validateLayout(JSON.parse(JSON.stringify(l)))).toEqual(l);
    const old = JSON.parse(JSON.stringify(generateLayout({ bedX: 245, bedY: 245, margin: 0.5, bandCut: 0 })));
    delete old.params.bandCut;
    const v = validateLayout(old);
    expect(v.frame!.bandCuts).toBeUndefined();
    expect(v.params.bandCut).toBe(0);
    // Hand-removing the cuts from a v1.5.1 layout is still caught.
    const edited = JSON.parse(JSON.stringify(l));
    delete edited.params.bandCut;
    expect(() => validateLayout(edited)).toThrow(/does not match/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, bandCut: 0.3 })).toThrow(/bandCut/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, bandCut: 2.8 })).toThrow(/bandCut/);
    // Council: a 3 mm band with cuts weakened the whole-cell check; cuts next to wide ribs broke the mesh.
    expect(() => generateLayout({ bedX: 245, bedY: 245, band: 3 })).toThrow(/at least 3.5/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, band: 3, bandCut: 0 })).not.toThrow();
    expect(() => generateLayout({ bedX: 300, bedY: 300, zonesX: 3, zonesY: 3, rib: 6, band: 4.5, bandCut: 2, patchSize: 13 })).toThrow(/within 0.3 mm of the 6 mm ribs/);
    expect(() => generateLayout({ bedX: 80, bedY: 80, zonesX: 2, zonesY: 2 })).toThrow(/smaller margin/);
    // Every accepted layout in a sweep has a closed frame mesh.
    for (const [bed, rib, bandCut, patchSize] of [[300, 6, 2, 0], [150, 1.2, 2, 0], [245, 2.4, 1.2, 12], [120, 1.2, 0.8, 0]] as const) {
      let lay;
      try {
        lay = generateLayout({ bedX: bed, bedY: bed, zonesX: 2, zonesY: 2, rib, bandCut, patchSize, band: Math.max(3.5, rib / 2 + 1.5, bandCut + 1) });
      } catch {
        continue;
      }
      const { tris } = frameMeshData(lay.frame!, lay.params.layerHeight);
      const edges = new Map<string, number>();
      for (const [a, b, c] of tris) for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.set(`${p},${q}`, (edges.get(`${p},${q}`) ?? 0) + 1);
      for (const [k, n] of edges) {
        const [p, q] = k.split(",");
        expect(n).toBe(1);
        expect(edges.get(`${q},${p}`)).toBe(1);
      }
    }
  });
});

describe("ladder 3MF", () => {
  const l = generateLayout({ bedX: 245, bedY: 245 });
  const zip = ladder3mf(l);
  const files = unzipStore(zip);
  it("is a 3MF package with one named, placed object per patch, plus the frame", () => {
    expect([...files.keys()]).toEqual(["[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model", "Metadata/ladder_layout.json", "Metadata/model_settings.config"]);
    // Per-object settings (Orca reads them on import; checked on real slices), for every patch and the frame, matched to
    // the model's object ids and names: elephant-foot compensation 0 everywhere (patch beads touch instead of leaving a
    // 2 × 0.15 mm groove); patches one wall, infill along X; frame without overhang slow-down, all walls, rib/2-wide lines.
    const cfg = new TextDecoder().decode(files.get("Metadata/model_settings.config"));
    const objs = [...cfg.matchAll(/<object id="(\d+)"><metadata key="name" value="([^"]+)"\/>((?:<metadata key="[^"]+" value="[^"]*"\/>)*)<\/object>/g)];
    expect(objs.length).toBe(l.patches.length + (l.frame ? 1 : 0));
    const settingsOf = (m: string) => Object.fromEntries([...m.matchAll(/key="([^"]+)" value="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    for (const [, , name, m] of objs) {
      const st = settingsOf(m);
      expect(st.elefant_foot_compensation).toBe("0");
      if (name === "L_frame") {
        expect(st).toEqual({ ...LADDER_FRAME_SETTINGS, outer_wall_line_width: "0.6", inner_wall_line_width: "0.6" });
        expect(st.enable_overhang_speed).toBe("0");
        expect(st.detect_overhang_wall).toBe("0");
      } else {
        expect(st).toEqual(LADDER_PATCH_SETTINGS);
        expect(st.wall_loops).toBe("1");
      }
    }
    // A rib whose half is not a sensible line width keeps the profile's widths.
    expect(frameSettings(generateLayout({ bedX: 245, bedY: 245, rib: 2, strip: 0.9 })).outer_wall_line_width).toBeUndefined();
    // v1.5.2: Arachne left a tiny loop (retract, prime, lift) on every lattice node: classic walls, random seams.
    expect(LADDER_FRAME_SETTINGS).toMatchObject({ wall_generator: "classic", seam_position: "random", gap_fill_target: "nowhere" });
    // v1.5.3: patch walls start on the painted seam (front face, near the infill's first corner), no brim ears.
    expect(LADDER_PATCH_SETTINGS).toMatchObject({ seam_position: "back", retract_after_outer_wall: "0", brim_type: "no_brim", wall_loops: "1" });
    expect(LADDER_FRAME_SETTINGS.brim_type).toBe("no_brim");
    expect(LADDER_PROJECT_SETTINGS.process).toMatchObject({ print_order: "as_obj_list", reduce_crossing_wall: "0" });
    expect(Number(LADDER_PROJECT_SETTINGS.filament.filament_retraction_minimum_travel)).toBeGreaterThan(SEAM_FROM_CORNER);
    const model = new TextDecoder().decode(files.get("3D/3dmodel.model"));
    for (const [, id, name] of objs) expect(model).toContain(`<object id="${id}" name="${name}" type="model">`);
    const xml = new TextDecoder().decode(files.get("3D/3dmodel.model"));
    const names = [...xml.matchAll(/<object id="\d+" name="([^"]+)"/g)].map((m) => m[1]);
    // Fail-safe print order (with Orca's "As object list"): ascending offset, the frame (offset 0) in its place.
    const order = ladderObjectOrder(l).map((p) => (p === "frame" ? "L_frame" : p.name));
    expect(names).toEqual(order);
    expect(new Set(names).size).toBe(l.patches.length + 1);
    const offs = names.map((n) => (n === "L_frame" ? 0 : l.patches.find((p) => p.name === n)!.offset));
    expect(offs).toEqual([...offs].sort((a, b) => a - b));
    const frameMesh = frameMeshData(l.frame!, l.params.layerHeight, frameSeamSpots(l));
    expect((xml.match(/<triangle /g) ?? []).length).toBe(20 * l.patches.length + frameMesh.tris.length);
    // Seam enforcers: 2 triangles per patch, the frame's painted faces.
    expect((xml.match(/paint_seam="4"/g) ?? []).length).toBe(2 * l.patches.length + frameMesh.seam.filter(Boolean).length);
    const noFrame = new TextDecoder().decode(unzipStore(ladder3mf(generateLayout({ bedX: 245, bedY: 245, frame: false }))).get("3D/3dmodel.model"));
    expect([...noFrame.matchAll(/name="(L_frame)"/g)].length).toBe(0);
    const s0 = ladderObjectOrder(l)[0] as (typeof l.patches)[number];
    const t = xml.match(/<item objectid="1" transform="([^"]+)"/)![1].split(" ").map(Number);
    expect(t[9]).toBeCloseTo((s0.rect.x0 + s0.rect.x1) / 2, 3);
    expect(t[10]).toBeCloseTo((s0.rect.y0 + s0.rect.y1) / 2, 3);
    expect(xml).toContain(`z="${l.params.layerHeight}"`);
    expect(JSON.parse(new TextDecoder().decode(files.get("Metadata/ladder_layout.json")))).toEqual(l);
  });
  it("passes the system unzip's CRC check", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "ladder-")), "l.3mf");
    await Bun.write(path, zip);
    const p = Bun.spawnSync(["unzip", "-t", path]);
    expect(p.exitCode).toBe(0);
    expect(new TextDecoder().decode(p.stdout)).toContain("No errors detected");
  });
});
