/**
 * MCP smoke test: spawn the server over stdio, list tools, run correct_mesh on
 * the test7 backlit fixture, then the ladder workflow (generate_ladder_test,
 * prepare_ladder_gcode on a real Orca slice, analyze_ladder on a synthetic
 * photo) and check the results.
 *
 *   bun scripts/mcp-smoke.ts                       # bun server/main.ts mcp
 *   bun scripts/mcp-smoke.ts ./release/klipper-bed-mesh   # compiled binary
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseMeshText } from "../src/core/correct";
import { encodeImagePng } from "../src/core/image";
import { LADDER_TAG, verifyLadderOffsets } from "../src/core/ladder/gcode";
import { validateLayout } from "../src/core/ladder/layout";
import { renderLadderPhoto } from "../tests/helpers/ladderSynth";

const root = resolve(import.meta.dir, "..");
const binary = process.argv[2];
const command = binary ? resolve(binary) : process.execPath;
const args = binary ? ["mcp"] : [join(root, "server/main.ts"), "mcp"];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const home = mkdtempSync(join(tmpdir(), "bed-mesh-smoke-"));
const transport = new StdioClientTransport({
  command,
  args,
  // No MOONRAKER_URL: printer tools must not be registered.
  env: { PATH: process.env.PATH ?? "", BED_MESH_HOME: home },
  stderr: "inherit",
});
const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log("tools:", names.join(", "));
assert(names.includes("correct_mesh") && names.includes("get_history"), "core tools listed");
assert(["plan_probe", "merge_probe", "calibrate_probe_offset"].every((n) => names.includes(n)), "probe tools listed");
assert(!names.includes("apply_mesh"), "printer tools hidden without MOONRAKER_URL");
for (const n of ["generate_coarse_test", "analyze_coarse_test", "generate_ladder_test", "prepare_ladder_gcode", "analyze_ladder"]) assert(names.includes(n), `${n} listed`);

const meshText = readFileSync(join(root, "tests/fixtures/mesh-test7.cfg"), "utf8");
const t0 = performance.now();
const res = (await client.callTool({
  name: "correct_mesh",
  arguments: {
    mesh_text: meshText,
    image_path: join(root, "tests/fixtures/test7-phone-backlit.jpg"),
    mode: "backlit",
    session: "smoke",
  },
})) as { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
console.log(`correct_mesh: ${Math.round(performance.now() - t0)} ms`);
assert(!res.isError, `correct_mesh failed: ${res.content[0]?.text}`);
const textOut = res.content.find((c) => c.type === "text")?.text ?? "";
const json = JSON.parse(textOut.slice(textOut.indexOf("Full JSON:\n") + "Full JSON:\n".length));
const corrected = parseMeshText(json.mesh);
assert(corrected.points.length === 16 && corrected.points[0].length === 16, "16x16 corrected mesh");
assert(json.deltas.flat().some((d: number) => d !== 0), "non-zero deltas");
assert(existsSync(json.annotatedImagePath), "annotated image written");
const png = readFileSync(json.annotatedImagePath);
assert(png[0] === 0x89 && png[1] === 0x50, "annotated image is a PNG");
assert(res.content.some((c) => c.type === "image" && c.data), "image content attached");
console.log(textOut.split("\n").slice(0, 6).join("\n"));

const hist = (await client.callTool({ name: "get_history", arguments: { session: "smoke" } })) as {
  content: { text: string }[];
};
const session = JSON.parse(hist.content[0].text);
assert(session.iterations.length === 1, "history has one iteration");

// ---- ladder workflow
type Res = { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
const textOf = (r: Res) => r.content.find((c) => c.type === "text")?.text ?? "";
const jsonAfter = (t: string, marker: string) => JSON.parse(t.slice(t.indexOf(marker) + marker.length).trim().split("\n")[0]);
const work = mkdtempSync(join(tmpdir(), "bed-mesh-smoke-ladder-"));

let t = performance.now();
const gen = (await client.callTool({ name: "generate_ladder_test", arguments: { bed_x: 245, bed_y: 245, out_dir: work } })) as Res;
assert(!gen.isError, `generate_ladder_test failed: ${textOf(gen)}`);
const genLayout = validateLayout(jsonAfter(textOf(gen), "Layout JSON:"));
assert(genLayout.patches.length === 144, "default ladder has 144 patches (3×3 zones of 4×4 on 245 mm)");
const threemf = readFileSync(join(work, "bed-ladder-3x3.3mf"));
assert(threemf[0] === 0x50 && threemf[1] === 0x4b, "3MF is a ZIP");
console.log(`generate_ladder_test: ${Math.round(performance.now() - t)} ms, ${threemf.length} B 3MF`);

// Real OrcaSlicer slice of the small ladder (tests/fixtures/ladder-small-v13-*: v1.3 defaults).
const smallLayoutPath = join(root, "tests/fixtures/ladder-small-v13-layout.json");
const small = validateLayout(JSON.parse(readFileSync(smallLayoutPath, "utf8")));
const gcodeIn = join(work, "small.gcode");
writeFileSync(gcodeIn, readFileSync(join(root, "tests/fixtures/ladder-small-v13-orca-exclude.gcode")));
t = performance.now();
const prep = (await client.callTool({ name: "prepare_ladder_gcode", arguments: { gcode_path: gcodeIn, layout: smallLayoutPath, fail_safe: false } })) as Res;
assert(!prep.isError, `prepare_ladder_gcode failed: ${textOf(prep)}`);
const prepared = readFileSync(join(work, "small.ladder.gcode"), "utf8");
const applied = prepared.split("\n").filter((l) => l.includes(LADDER_TAG) && / offset /.test(l));
for (const p of small.patches) {
  const line = applied.find((l) => l.includes(` ${p.name} offset`));
  assert(line && Math.abs(Number(/ offset (-?[\d.]+)/.exec(line)![1]) - p.offset) < 1e-9, `${p.name} got its offset`);
}
assert(verifyLadderOffsets(prepared) === 0, "cumulative Z_ADJUST returns to 0");
console.log(`prepare_ladder_gcode: ${Math.round(performance.now() - t)} ms, ${applied.length} patches`);

const field = (x: number, y: number) => 0.03 - 0.0003 * x + 0.0002 * y;
const photo = join(work, "ladder-photo.png");
writeFileSync(photo, encodeImagePng(renderLadderPhoto(small, field)));
t = performance.now();
const an = (await client.callTool({
  name: "analyze_ladder",
  arguments: { image_path: photo, layout: smallLayoutPath, mesh_text: meshText, session: "smoke" },
})) as Res;
assert(!an.isError, `analyze_ladder failed: ${textOf(an)}`);
const aj = JSON.parse(textOf(an).slice(textOf(an).indexOf("Full JSON:\n") + "Full JSON:\n".length));
assert(parseMeshText(aj.mesh).points.length === 16, "corrected mesh");
for (const z of aj.zones) {
  const zr = small.zones.find((q) => q.zx === z.zx && q.zy === z.zy)!;
  assert(Math.abs(z.delta - field(zr.cx, zr.cy)) <= 0.02, `zone ${z.zx},${z.zy} recovered`);
}
assert(an.content.some((c) => c.type === "image" && c.data), "annotated image attached");
console.log(`analyze_ladder: ${Math.round(performance.now() - t)} ms`);
console.log(textOf(an).split("\n").slice(0, 3).join("\n"));

const hist2 = (await client.callTool({ name: "get_history", arguments: { session: "smoke" } })) as { content: { text: string }[] };
assert(JSON.parse(hist2.content[0].text).ladders.length === 1, "history has one ladder record");
await client.close();
console.log("MCP smoke test: OK");
