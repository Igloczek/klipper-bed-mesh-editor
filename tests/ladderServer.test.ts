import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseMeshText } from "@/core/correct";
import { sessionMmPerUnit } from "@/core/history";
import { encodeImagePng } from "@/core/image";
import { LADDER_TAG, verifyLadderOffsets } from "@/core/ladder/gcode";
import { validateLayout } from "@/core/ladder/layout";
import { validateCoarseLayout } from "@/core/ladder/coarse";
import { serializeMesh } from "@/utils/meshParser";
import { createMcpServer } from "../server/mcp";
import { loadSession } from "../server/historyStore";
import { handleApi } from "../server/web";
import { fakePrinterCfg, FIXTURES, fixtureBytes, fixtureText } from "./helpers/fixtures";
import { renderLadderPhoto } from "./helpers/ladderSynth";
import { renderCoarsePhoto } from "./helpers/coarseSynth";
import { startMockMoonraker } from "./helpers/mockMoonraker";

// These tests analyse and encode full-size photos: 1-2 s each on a fast machine, over Bun's default 5 s on a slow busy one.
setDefaultTimeout(120_000);

const block = fixtureText("mesh-test7.cfg");
const smallLayoutPath = join(FIXTURES, "ladder-small-noframe-layout.json");
const smallLayout = validateLayout(JSON.parse(fixtureText("ladder-small-noframe-layout.json")));
const field = (x: number, y: number) => 0.03 - 0.0003 * x + 0.0002 * y;
let photoPng: Uint8Array;

let home: string;
let work: string;
const prevHome = process.env.BED_MESH_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "bed-mesh-ladder-home-"));
  work = mkdtempSync(join(tmpdir(), "bed-mesh-ladder-work-"));
  process.env.BED_MESH_HOME = home;
  photoPng = encodeImagePng(renderLadderPhoto(smallLayout, field));
});
afterAll(() => {
  if (prevHome === undefined) delete process.env.BED_MESH_HOME;
  else process.env.BED_MESH_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

let mock: ReturnType<typeof startMockMoonraker> | undefined;
afterEach(() => {
  mock?.stop();
  mock = undefined;
});

async function connect(env: Record<string, string | undefined>) {
  const server = createMcpServer(env, fetch, { pollMs: 10, restartTimeoutMs: 2000 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}

type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] };
async function call(c: Client, name: string, args: Record<string, unknown>) {
  return (await c.callTool({ name, arguments: args })) as ToolResult;
}
const textOf = (r: ToolResult) => r.content.find((x) => x.type === "text")!.text!;
/** Every patch got exactly its offset, and the cumulative adjustment returns to 0. */
function expectAllOffsets(gcode: string) {
  const applied = gcode.split("\n").filter((l) => l.includes(LADDER_TAG) && / offset /.test(l));
  expect(applied.length).toBe(smallLayout.patches.length);
  for (const p of smallLayout.patches) {
    const line = applied.find((l) => l.includes(` ${p.name} offset`));
    expect(line).toBeDefined();
    expect(Number(/ offset (\S+)$/.exec(line!)![1])).toBeCloseTo(p.offset, 6);
  }
  expect(verifyLadderOffsets(gcode)).toBe(0);
}
const jsonAfter = (t: string, marker: string) => JSON.parse(t.slice(t.indexOf(marker) + marker.length).trim().split("\n")[0]);

describe("MCP ladder tools", () => {
  it("are registered without MOONRAKER_URL (they never touch the printer)", async () => {
    const c = await connect({});
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["analyze_coarse_test", "analyze_ladder", "calibrate_probe_offset", "correct_mesh", "generate_coarse_test", "generate_ladder_test", "get_history", "merge_probe", "plan_probe", "prepare_ladder_gcode"]);
  });

  it("generate_ladder_test writes a 3MF and a layout", async () => {
    const c = await connect({});
    const r = await call(c, "generate_ladder_test", { bed_x: 245, bed_y: 245, out_dir: join(work, "gen") });
    expect(r.isError).toBeFalsy();
    const t = textOf(r);
    expect(t).toContain("144 objects");
    const layout = validateLayout(jsonAfter(t, "Layout JSON:"));
    expect(layout.patches.length).toBe(144);
    expect(existsSync(join(work, "gen", "bed-ladder-3x3.3mf"))).toBe(true);
    expect(existsSync(join(work, "gen", "bed-ladder-3x3.layout.json"))).toBe(true);
    const bad = await call(c, "generate_ladder_test", { bed_x: 245, bed_y: 245, offsets: [0, 0.3] });
    expect(bad.isError).toBe(true);
    // Two offsets can never be read (v1.5.4): refused for new ladders.
    const two = await call(c, "generate_ladder_test", { bed_x: 245, bed_y: 245, offsets: [0, 0.04] });
    expect(two.isError).toBe(true);
  });

  it("prepare_ladder_gcode on a real Orca slice writes a new file and leaves the input alone", async () => {
    const c = await connect({});
    const input = join(work, "orca.gcode");
    const original = fixtureText("ladder-small-noframe-orca-exclude.gcode");
    writeFileSync(input, original);
    // Layout accepted as a path.
    // Real slices in Orca's default (travel-optimised) order: refused in fail-safe mode (the default), fine without it.
    const refused = await call(c, "prepare_ladder_gcode", { gcode_path: input, layout: smallLayoutPath });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/As object list/);
    expect(existsSync(join(work, "orca.ladder.gcode"))).toBe(false);
    const r = await call(c, "prepare_ladder_gcode", { gcode_path: input, layout: smallLayoutPath, fail_safe: false });
    expect(r.isError).toBeFalsy();
    const summary = jsonAfter(textOf(r), "JSON:");
    expect(summary.objects.length).toBe(36);
    expect(textOf(r)).toMatch(/final reset without a move before the end G-code/);
    expect(summary.resetBeforeEndGcode).toBe(true);
    expect(readFileSync(input, "utf8")).toBe(original);
    expect(summary.frameSegments).toBe(0);
    expect(textOf(r)).toMatch(/no \[exclude_object\] section.*Unknown command.*add an empty \[exclude_object\]/);
    // The framed (default) ladder: the frame is reported and printed at 0.
    const framedIn = join(work, "framed.gcode");
    writeFileSync(framedIn, fixtureText("ladder-small-orca-exclude.gcode"));
    const fr = await call(c, "prepare_ladder_gcode", { gcode_path: framedIn, layout: join(FIXTURES, "ladder-small-layout.json"), fail_safe: false });
    expect(fr.isError).toBeFalsy();
    expect(jsonAfter(textOf(fr), "JSON:").frameSegments).toBe(2);
    expect(textOf(fr)).toMatch(/plus the binding frame L_frame \(2 labelled segments, printed at offset 0/);
    const out = readFileSync(join(work, "orca.ladder.gcode"), "utf8");
    expectAllOffsets(out);
    // Refuses to overwrite its input and writes nothing on failure.
    const same = await call(c, "prepare_ladder_gcode", { gcode_path: input, layout: smallLayoutPath, out_path: input });
    expect(same.isError).toBe(true);
    // Also through a symlink or a hard link to the input.
    symlinkSync(input, join(work, "sym.gcode"));
    linkSync(input, join(work, "hard.gcode"));
    for (const alias of ["sym.gcode", "hard.gcode"]) {
      const r2 = await call(c, "prepare_ladder_gcode", { gcode_path: input, layout: smallLayoutPath, out_path: join(work, alias) });
      expect(r2.isError).toBe(true);
    }
    expect(readFileSync(input, "utf8")).toBe(original);
    const plain = join(work, "plain.gcode");
    writeFileSync(plain, "G28\nG1 X10 Y10 E1\n");
    const missing = await call(c, "prepare_ladder_gcode", { gcode_path: plain, layout: smallLayoutPath });
    expect(missing.isError).toBe(true);
    expect(existsSync(join(work, "plain.ladder.gcode"))).toBe(false);
  });

  it("analyze_ladder with an unchanged mesh (global shift) does not offer apply_mesh (council round 12)", async () => {
    const c = await connect({});
    const r = await call(c, "analyze_ladder", {
      image_base64: Buffer.from(encodeImagePng(renderLadderPhoto(smallLayout, () => 0.18))).toString("base64"),
      layout: JSON.stringify(smallLayout),
      mesh_text: block,
    });
    expect(r.isError).toBeFalsy();
    const t = textOf(r);
    expect(t).not.toMatch(/apply with apply_mesh/);
    expect(t).not.toMatch(/Apply this correction/);
    expect(t).toMatch(/Mesh unchanged .*do NOT apply/);
  });

  it("analyze_ladder returns a corrected mesh, stores the session and calibrates correct_mesh", async () => {
    const c = await connect({});
    const r = await call(c, "analyze_ladder", {
      image_base64: Buffer.from(photoPng).toString("base64"),
      layout: JSON.stringify(smallLayout),
      mesh_text: block,
      session: "ladder-mcp",
    });
    expect(r.isError).toBeFalsy();
    const t = textOf(r);
    expect(t).toContain("[bed_mesh auto]");
    // v1.5.4 texture reading: the field (+0.02…+0.035) sits near the +0.04 end, so some zones may read
    // out of range (at +0.04): every zone is read, none uncertain, no global shift.
    expect(t).toMatch(/\d\/4 zones OK, \d out of range, 0 uncertain/);
    expect(t).not.toMatch(/GLOBAL SHIFT/);
    expect(r.content.some((x) => x.type === "image")).toBe(true);
    const s = await loadSession("ladder-mcp");
    expect(s?.ladders?.length).toBe(1);
    expect(s!.ladders![0].zones.length).toBe(4);
    for (const z of s!.ladders![0].zones) {
      const zr = smallLayout.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
      expect(Math.abs(z.delta - field(zr.cx, zr.cy))).toBeLessThanOrEqual(0.02);
    }
    // The same photo again replaces the record instead of adding one.
    await call(c, "analyze_ladder", { image_base64: Buffer.from(photoPng).toString("base64"), layout: smallLayoutPath, mesh_text: block, session: "ladder-mcp" });
    expect((await loadSession("ladder-mcp"))?.ladders?.length).toBe(1);
    const mpu = sessionMmPerUnit(s!, "backlit");
    expect(mpu).not.toBeNull();
    expect(sessionMmPerUnit(s!, "on-bed")).toBeNull(); // backlit ladder scores do not calibrate on-bed photos
    // correct_mesh in that session uses the ladder's calibration.
    const cm = await call(c, "correct_mesh", {
      image_base64: Buffer.from(fixtureBytes("test7-phone-backlit.jpg")).toString("base64"),
      mesh_text: block,
      mode: "backlit",
      session: "ladder-mcp",
    });
    expect(cm.isError).toBeFalsy();
    expect(textOf(cm)).toMatch(/ladder/);
  });

  it("analyze_ladder rejects max_delta above 0.20", async () => {
    const c = await connect({});
    const r = await call(c, "analyze_ladder", {
      image_base64: Buffer.from(photoPng).toString("base64"),
      layout: smallLayoutPath,
      mesh_text: block,
      max_delta: 0.25,
    });
    expect(r.isError).toBe(true);
  });
});

describe("apply_mesh max_delta (mocked Moonraker)", () => {
  function bumped(by: number) {
    const m = parseMeshText(block);
    m.points[5][6] = Number((m.points[5][6] + by).toFixed(6));
    return serializeMesh(m);
  }

  it("refuses > 0.10 by default, allows it with max_delta, never above 0.20", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    const c = await connect({ MOONRAKER_URL: mock.url });
    const def = await call(c, "apply_mesh", { mesh_text: bumped(0.14) });
    expect(def.isError).toBe(true);
    expect(textOf(def)).toMatch(/±0.1/);
    expect(mock.state.uploads).toEqual([]);
    const over = await call(c, "apply_mesh", { mesh_text: bumped(0.14), max_delta: 0.25 });
    expect(over.isError).toBe(true);
    expect(mock.state.uploads).toEqual([]);
    const ok = await call(c, "apply_mesh", { mesh_text: bumped(0.14), max_delta: 0.15 });
    expect(ok.isError).toBeFalsy();
    expect(mock.state.uploads.length).toBe(1);
    expect(mock.state.cfg).toContain(String(Number((parseMeshText(block).points[5][6] + 0.14).toFixed(6))));
  });
});

describe("web API ladder endpoints", () => {
  const post = (path: string, body: BodyInit, headers?: Record<string, string>) => {
    const req = new Request("http://127.0.0.1" + path, { method: "POST", body, headers });
    return handleApi(req, new URL(req.url));
  };

  it("generate -> prepare -> analyze", async () => {
    // The fixture predates the v1.3 strip/rib defaults (they are in params even without a frame).
    const g = await post("/api/ladder/generate", JSON.stringify({ bedX: 80, bedY: 80, zonesX: 2, zonesY: 2, offsets: [-0.04, 0, 0.04], frame: false, strip: 0.9, rib: 1.8, margin: 0.5, bandCut: 0, band: 3.5 }), {
      "content-type": "application/json",
    });
    expect(g.status).toBe(200);
    const gb = await g.json();
    expect(gb.layout).toEqual(smallLayout);
    expect(atob(gb.threemf.slice(0, 4)).slice(0, 2)).toBe("PK");
    // frame must be a boolean (or "true"/"false"); anything else is refused, not read as false.
    const badFrame = await post("/api/ladder/generate", JSON.stringify({ bedX: 80, bedY: 80, zonesX: 2, zonesY: 2, offsets: [-0.04, 0, 0.04], frame: "yes" }), {
      "content-type": "application/json",
    });
    expect(badFrame.status).toBe(400);
    expect((await badFrame.json()).error).toMatch(/frame must be true or false/);
    const twoOffsets = await post("/api/ladder/generate", JSON.stringify({ bedX: 80, bedY: 80, zonesX: 2, zonesY: 2, offsets: [0, 0.04], frame: false }), {
      "content-type": "application/json",
    });
    expect(twoOffsets.status).toBe(400);
    expect((await twoOffsets.json()).error).toMatch(/at least 3/);
    const wideGap = await post("/api/ladder/generate", JSON.stringify({ bedX: 80, bedY: 80, zonesX: 2, zonesY: 2, offsets: [-0.1, -0.04, 0.08, 0.1], frame: false }), {
      "content-type": "application/json",
    });
    expect(wideGap.status).toBe(400);
    expect((await wideGap.json()).error).toMatch(/at most 0.05 mm apart/);

    const pf = new FormData();
    pf.append("gcode", new Blob([fixtureText("ladder-small-noframe-orca-labels.gcode")]), "x.gcode");
    pf.append("layout", JSON.stringify(gb.layout));
    const p = await post("/api/ladder/prepare", pf);
    expect(p.status).toBe(200);
    const pb = await p.json();
    expect(pb.objects.length).toBe(36);
    expectAllOffsets(pb.gcode);

    // The web API never takes a server-side path as the layout (council review).
    const pathForm = new FormData();
    pathForm.append("gcode", new Blob(["G28\n"]), "x.gcode");
    pathForm.append("layout", JSON.stringify("/etc/hosts"));
    const pr = await post("/api/ladder/prepare", pathForm);
    expect(pr.status).toBe(400);
    expect((await pr.json()).error).toMatch(/layout must be the ladder layout JSON object/);

    const bad = new FormData();
    bad.append("gcode", new Blob(["G28\n"]), "x.gcode");
    bad.append("layout", JSON.stringify(gb.layout));
    expect((await post("/api/ladder/prepare", bad)).status).toBe(400);

    const af = new FormData();
    af.append("image", new Blob([photoPng as Uint8Array<ArrayBuffer>]), "p.png");
    af.append("layout", JSON.stringify(gb.layout));
    af.append("mesh", block);
    const a = await post("/api/ladder/analyze", af);
    expect(a.status).toBe(200);
    const ab = await a.json();
    expect(ab.mesh).toContain("[bed_mesh auto]");
    expect(ab.zones.length).toBe(4);
    expect(atob(ab.annotatedPng.slice(0, 8)).charCodeAt(1)).toBe(0x50);
  });
});

describe("MCP coarse Z test tools", () => {
  it("generate -> prepare (3MF accepted as the layout) -> analyse a backlit photo", async () => {
    const c = await connect({});
    const g = await call(c, "generate_coarse_test", { bed_x: 245, bed_y: 245, out_dir: join(work, "coarse") });
    expect(g.isError).toBeFalsy();
    const layout = validateCoarseLayout(jsonAfter(textOf(g), "Layout JSON:"));
    expect(layout.patches.length).toBe(9);
    expect(layout.links.length).toBeGreaterThan(0);
    const threemf = join(work, "coarse", "bed-coarse-z.3mf");
    expect(existsSync(threemf)).toBe(true);
    // A minimal one-layer slice in print order (comment labels), prepared through the tool.
    const lines = ["START_PRINT BED=60 EXTRUDER=210", "M83", ";LAYER_CHANGE", "G1 Z0.3 F720"];
    layout.patches.forEach((p, i) => {
      lines.push(`; printing object ${p.name} id:${i} copy 0`, `G1 X${p.rect.x0 + 1} Y${p.rect.y0 + 1} F9000`, `G1 X${p.rect.x1 - 1} Y${p.rect.y0 + 1} E.5`, `; stop printing object ${p.name} id:${i} copy 0`);
    });
    lines.push("END_PRINT", "");
    const gc = join(work, "coarse.gcode");
    writeFileSync(gc, lines.join("\n"));
    const pr = await call(c, "prepare_ladder_gcode", { gcode_path: gc, layout: threemf, fail_safe: false });
    expect(pr.isError).toBeFalsy();
    expect(textOf(pr)).toMatch(/Fail-safe: travels between objects at \+1\.2 mm/); // always on for the coarse test
    expect(textOf(pr)).toMatch(/Heat soak: 15 min before the first extrusion, nozzle at 150 °C, then back to 210 °C/); // from START_PRINT EXTRUDER=210
    expect(verifyLadderOffsets(readFileSync(join(work, "coarse.ladder.gcode"), "utf8"))).toBe(0);
    const png = encodeImagePng(renderCoarsePhoto(layout, -0.12));
    const a = await call(c, "analyze_coarse_test", { image_base64: Buffer.from(png).toString("base64"), layout: threemf, mode: "backlit", mesh_text: block });
    expect(a.isError).toBeFalsy();
    const r = jsonAfter(textOf(a), "Full JSON:");
    expect(Math.abs(r.bestOffset + 0.12)).toBeLessThanOrEqual(0.03);
    expect(r.action.positionEndstopDelta).toBeGreaterThan(0);
    expect(textOf(a)).toMatch(/position_endstop/);
    expect(parseMeshText(r.mesh).points[0][0]).toBeCloseTo(parseMeshText(block).points[0][0] + r.action.correction, 5);
    // A ladder layout is refused by the coarse analysis.
    const wrong = await call(c, "analyze_coarse_test", { image_base64: Buffer.from(png).toString("base64"), layout: smallLayoutPath, mode: "backlit" });
    expect(wrong.isError).toBe(true);
  });
});
