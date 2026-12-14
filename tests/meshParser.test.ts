import { describe, expect, it } from "bun:test";
import { extractMeshBlock, parseMesh, replaceMeshBlock, replaceMeshPoints, serializeMesh } from "@/utils/meshParser";
import { parseMeshText } from "@/core/correct";
import { fakePrinterCfg, fixtureText } from "./helpers/fixtures";

const block = fixtureText("mesh-test7.cfg");

describe("mesh parsing", () => {
  it("parses the committed fixture blocks", () => {
    for (const n of [2, 3, 4, 5, 6, 7, 8]) {
      const m = parseMeshText(fixtureText(`mesh-test${n}.cfg`));
      expect(m.name).toBe("auto");
      expect(m.points.length).toBe(16);
      expect(m.points.every((r) => r.length === 16)).toBe(true);
    }
    const m = parseMeshText(block);
    expect(m.points[0][0]).toBeCloseTo(-0.7725, 6);
    expect(m.algo).toBe("bicubic");
    expect(m.maxY).toBeCloseTo(244.95, 6);
  });

  it("round-trips through serializeMesh", () => {
    const m = parseMesh(block)!;
    expect(parseMesh(serializeMesh(m))).toEqual(m);
    expect(serializeMesh(m).trim()).toBe(block.trim());
  });

  it("extracts the named section from a whole printer.cfg", () => {
    const cfg = fakePrinterCfg(block);
    expect(extractMeshBlock(cfg, "auto")?.trim()).toBe(block.trim());
    expect(extractMeshBlock(cfg)?.trim()).toBe(block.trim());
    expect(parseMeshText(cfg).points.length).toBe(16);
    expect(extractMeshBlock(cfg, "missing")).toBeNull();
  });

  it("replaceMeshBlock changes only the bed_mesh section", () => {
    const cfg = fakePrinterCfg(block);
    const m = parseMesh(block)!;
    m.points[3][4] += 0.05;
    const updated = replaceMeshBlock(cfg, "auto", serializeMesh(m));
    const before = cfg.split("\n");
    const after = updated.split("\n");
    expect(after.length).toBe(before.length);
    const changed = after.flatMap((l, i) => (l !== before[i] ? [i] : []));
    expect(changed.length).toBe(1);
    expect(parseMeshText(updated).points[3][4]).toBeCloseTo(m.points[3][4], 6);
    // the other profile is untouched
    expect(extractMeshBlock(updated, "other")).toBe(extractMeshBlock(cfg, "other"));
    expect(() => replaceMeshBlock(cfg, "nope", block)).toThrow();
  });

  it("keeps hyphenated/spaced profile names", () => {
    expect(parseMesh(block.replace("[bed_mesh auto]", "[bed_mesh pei-sheet 2]"))!.name).toBe("pei-sheet 2");
  });

  it("replaceMeshPoints swaps only the point rows", () => {
    const m = parseMesh(block)!;
    const pts = m.points.map((r) => r.map((v) => v + 0.005));
    const out = replaceMeshPoints(block, pts);
    const a = block.split("\n");
    const b = out.split("\n");
    expect(b.length).toBe(a.length);
    expect(b.filter((l, i) => l !== a[i]).length).toBe(16);
    expect(parseMesh(out)!.points[5][5]).toBeCloseTo(pts[5][5], 6);
    expect({ ...parseMesh(out)!, points: [] }).toEqual({ ...m, points: [] });
  });

  it("rejects text without a mesh", () => {
    expect(() => parseMeshText("[printer]\nfoo: bar")).toThrow(/No bed mesh/);
  });
});
