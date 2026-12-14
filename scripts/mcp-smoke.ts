/**
 * MCP smoke test: spawn the server over stdio, list tools, run correct_mesh on
 * the test7 backlit fixture and check the result.
 *
 *   bun scripts/mcp-smoke.ts                       # bun server/main.ts mcp
 *   bun scripts/mcp-smoke.ts ./release/klipper-bed-mesh   # compiled binary
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseMeshText } from "../src/core/correct";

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
assert(!names.includes("apply_mesh"), "printer tools hidden without MOONRAKER_URL");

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
await client.close();
console.log("MCP smoke test: OK");
