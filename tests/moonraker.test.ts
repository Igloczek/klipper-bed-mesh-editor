import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CAPTURE_GCODE, Moonraker } from "../server/moonraker";
import { createMcpServer } from "../server/mcp";
import { parseMeshText } from "@/core/correct";
import { serializeMesh } from "@/utils/meshParser";
import { fakePrinterCfg, fixtureBytes, fixtureText } from "./helpers/fixtures";
import { startMockMoonraker } from "./helpers/mockMoonraker";

const block = fixtureText("mesh-test7.cfg");
let mock: ReturnType<typeof startMockMoonraker>;
afterEach(() => mock?.stop());

function client(url: string) {
  return new Moonraker(url, fetch, { pollMs: 10, restartTimeoutMs: 2000 });
}

function newerMesh() {
  const m = parseMeshText(block);
  m.points = m.points.map((row) => row.map((v) => Number((v + 0.01).toFixed(6))));
  return serializeMesh(m);
}

describe("Moonraker client (mocked)", () => {
  it("reads status and the mesh block", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([0xff, 0xd8]));
    const mr = client(mock.url);
    const s = await mr.status();
    expect(s).toMatchObject({ klippy: "ready", printState: "standby", busy: false, meshProfile: "auto" });
    const { block: got } = await mr.getMesh();
    expect(got.trim()).toBe(block.trim());
    expect(mock.state.scripts).toEqual([]); // read-only
  });

  it("capture runs only the fixed parking sequence", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), fixtureBytes("test7-webcam.jpg"));
    const bytes = await client(mock.url).captureBed();
    expect(bytes.length).toBeGreaterThan(1000);
    expect(mock.state.scripts).toEqual([CAPTURE_GCODE.join("\n")]);
    expect(CAPTURE_GCODE).toEqual(["G28", "G90", "G1 Z150 F600", "G1 X-3 Y135 F6000", "M400"]);
  });

  it("refuses to move or write while printing", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    mock.state.printState = "printing";
    const mr = client(mock.url);
    await expect(mr.captureBed()).rejects.toThrow(/busy/);
    await expect(mr.applyMesh(newerMesh())).rejects.toThrow(/busy/);
    mock.state.printState = "paused";
    await expect(mr.applyMesh(newerMesh())).rejects.toThrow(/busy/);
    expect(mock.state.scripts).toEqual([]);
    expect(mock.state.uploads).toEqual([]);
    expect(mock.state.restarts).toBe(0);
  });

  it("apply: backup, replace only [bed_mesh auto], restart, G28, verify", async () => {
    const original = fakePrinterCfg(block);
    mock = startMockMoonraker(original, new Uint8Array([1]));
    const next = newerMesh();
    const r = await client(mock.url).applyMesh(next);
    expect(r.verified).toBe(true);
    expect(r.maxDiff).toBeLessThan(1e-6);
    expect(mock.state.copies).toEqual([{ source: "config/printer.cfg", dest: `config/${r.backup}` }]);
    expect(mock.state.files.get(`config/${r.backup}`)).toBe(original);
    expect(mock.state.uploads.length).toBe(1);
    expect(mock.state.uploads[0]).toMatchObject({ root: "config", name: "printer.cfg" });
    expect(mock.state.restarts).toBe(1);
    expect(mock.state.scripts).toEqual(["G28"]);
    // only the 16 point lines of the auto profile changed
    const a = original.split("\n");
    const b = mock.state.cfg.split("\n");
    expect(b.length).toBe(a.length);
    const changed = b.flatMap((l, i) => (l !== a[i] ? [l] : []));
    expect(changed.length).toBe(16);
    expect(changed.every((l) => l.startsWith("#*# \t"))).toBe(true);
  });

  it("apply refuses a mesh of a different size", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    const small = "#*# [bed_mesh auto]\n#*# version = 1\n#*# points =\n#*# \t0, 0, 0\n#*# \t0, 0, 0\n#*# \t0, 0, 0\n#*# x_count = 3\n#*# y_count = 3";
    await expect(client(mock.url).applyMesh(small)).rejects.toThrow(/size/);
    expect(mock.state.uploads).toEqual([]);
  });
});

describe("apply_mesh guard rails (mocked)", () => {
  it("refuses any profile other than auto, even if it exists in printer.cfg", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    const other = "#*# [bed_mesh other]\n#*# version = 1\n#*# points =\n#*# \t0, 0, 0\n#*# \t0, 0, 0\n#*# \t0, 0, 0\n#*# x_count = 3\n#*# y_count = 3";
    await expect(client(mock.url).applyMesh(other)).rejects.toThrow(/only \[bed_mesh auto\]/);
    expect(mock.state.uploads).toEqual([]);
    expect(mock.state.copies).toEqual([]);
  });

  it("re-checks idle before upload/restart and names the backup on failure", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    // A print is started from another UI right after the backup copy.
    const racing: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetch(input, init);
      if (String(input).includes("/server/files/copy")) mock.state.printState = "printing";
      return res;
    }, { preconnect: fetch.preconnect });
    const mr = new Moonraker(mock.url, racing, { pollMs: 10, restartTimeoutMs: 2000 });
    await expect(mr.applyMesh(newerMesh())).rejects.toThrow(/busy.*backup of the previous printer\.cfg: config\/printer\.cfg\.bak-/);
    expect(mock.state.uploads).toEqual([]);
    expect(mock.state.restarts).toBe(0);
    expect(mock.state.scripts).toEqual([]);
  });

  it("refuses a change larger than ±0.10 mm per point", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    const m = parseMeshText(block);
    m.points[3][4] += 0.15;
    await expect(client(mock.url).applyMesh(serializeMesh(m))).rejects.toThrow(/±0.1/);
    expect(mock.state.uploads).toEqual([]);
  });

  it("keeps every non-point line of the printer copy (geometry is never defaulted)", async () => {
    const original = fakePrinterCfg(block);
    mock = startMockMoonraker(original, new Uint8Array([1]));
    // A mesh text with deliberately wrong geometry: only its points may be used.
    const m = parseMeshText(block);
    m.points = m.points.map((row) => row.map((v) => Number((v - 0.02).toFixed(6))));
    const tampered = serializeMesh(m).replace(/min_x = [^\n]+/, "min_x = 99").replace(/algo = [^\n]+/, "algo = lagrange");
    const r = await client(mock.url).applyMesh(tampered);
    expect(r.verified).toBe(true);
    const a = original.split("\n");
    const b = mock.state.cfg.split("\n");
    expect(b.length).toBe(a.length);
    expect(b.filter((l, i) => l !== a[i]).every((l) => l.startsWith("#*# \t"))).toBe(true);
    expect(mock.state.cfg).not.toContain("min_x = 99");
  });
});

describe("MCP tool surface", () => {
  async function connect(env: Record<string, string | undefined>) {
    const server = createMcpServer(env);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), c.connect(b)]);
    return c;
  }

  it("hides printer tools without MOONRAKER_URL", async () => {
    const c = await connect({});
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["analyze_coarse_test", "analyze_ladder", "calibrate_probe_offset", "correct_mesh", "generate_coarse_test", "generate_ladder_test", "get_history", "merge_probe", "plan_probe", "prepare_ladder_gcode"]);
  });

  it("exposes exactly the safe printer tools with MOONRAKER_URL", async () => {
    mock = startMockMoonraker(fakePrinterCfg(block), new Uint8Array([1]));
    const c = await connect({ MOONRAKER_URL: mock.url });
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "analyze_coarse_test",
      "analyze_ladder",
      "apply_mesh",
      "calibrate_probe_offset",
      "capture_bed",
      "correct_mesh",
      "generate_coarse_test",
      "generate_ladder_test",
      "get_history",
      "get_mesh",
      "merge_probe",
      "plan_probe",
      "prepare_ladder_gcode",
      "printer_status",
    ]);
    const res = (await c.callTool({ name: "get_mesh", arguments: {} })) as { content: { text: string }[] };
    expect(res.content[0].text).toContain("[bed_mesh auto]");
    const st = (await c.callTool({ name: "printer_status", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(st.content[0].text).klippy).toBe("ready");
  });

  it("correct_mesh reports errors as tool errors", async () => {
    const c = await connect({});
    const res = (await c.callTool({ name: "correct_mesh", arguments: { mesh_text: "nope", mode: "backlit" } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/image_path or image_base64/);
  });
});
