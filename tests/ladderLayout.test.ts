import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultZones, generateLayout, latinSquare, offsetCode, parsePatchName, patchName, validateLayout } from "@/core/ladder/layout";
import { ladder3mf, unzipStore } from "@/core/ladder/threemf";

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

describe("ladder layout (default: 4×4 zones of 5×5 patches)", () => {
  const l = generateLayout({ bedX: 245, bedY: 245 });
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
    const p = generateLayout({ bedX: 250, bedY: 210 });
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
    const c = generateLayout({ bedX: 300, bedY: 220, zonesX: 3, zonesY: 2, offsets: [0.06, -0.06, 0], patchSize: 15, gap: 2, margin: 2, layerHeight: 0.25 });
    expect(c.patches.length).toBe(3 * 2 * 9);
    expect(c.params.offsets).toEqual([-0.06, 0, 0.06]);
    expect(c.patch).toBe(15);
    expect(c.sheet).toEqual({ x0: 80.5, y0: 64, x1: 219.5, y1: 156 });
    expect(c.zones[1].rect.x0 - c.zones[0].rect.x1).toBeCloseTo(2, 6);
  });
  it("fits zone counts to the bed and needs at least 2×2 zones (fiducial off-centre, inside the sheet)", () => {
    expect(defaultZones(245, 245)).toEqual({ zonesX: 4, zonesY: 4 });
    expect(defaultZones(300, 200)).toEqual({ zonesX: 5, zonesY: 3 });
    expect(defaultZones(100, 100)).toEqual({ zonesX: 2, zonesY: 2 });
    expect(() => generateLayout({ bedX: 245, bedY: 245, zonesX: 1 })).toThrow(/zonesX/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, zonesY: 1 })).toThrow(/zonesY/);
  });
  it("rejects bad parameters", () => {
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [-0.25, 0, 0.1] })).toThrow(/0.2/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [0, 0] })).toThrow(/Duplicate/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, offsets: [0.0005, 0.04] })).toThrow(/0.001/);
    expect(() => generateLayout({ bedX: 100, bedY: 245, zonesX: 4 })).toThrow(/min 6 mm/);
    expect(() => generateLayout({ bedX: 245, bedY: 245, patchSize: 20 })).toThrow(/do not fit/);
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
    expect(() => validateLayout({ ...l, version: 2 })).toThrow(/version/);
    expect(() => validateLayout({ ...l, params: { ...l.params, foo: "x" } })).toThrow(/Unknown ladder parameter/);
  });
});

describe("ladder 3MF", () => {
  const l = generateLayout({ bedX: 245, bedY: 245 });
  const zip = ladder3mf(l);
  const files = unzipStore(zip);
  it("is a 3MF package with one named, placed object per patch", () => {
    expect([...files.keys()]).toEqual(["[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model", "Metadata/ladder_layout.json"]);
    const xml = new TextDecoder().decode(files.get("3D/3dmodel.model"));
    const names = [...xml.matchAll(/<object id="\d+" name="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(l.patches.map((s) => s.name));
    expect((xml.match(/<triangle /g) ?? []).length).toBe(12 * l.patches.length);
    const s0 = l.patches[0];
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
