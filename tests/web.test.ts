import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleApi, startWebServer } from "../server/web";
import { fixtureBytes, fixtureText } from "./helpers/fixtures";

// These tests correct a full-size photo up to three times: over 1 s on a fast machine, near Bun's default 5 s on a slow busy one.
setDefaultTimeout(120_000);

let home: string;
const prevHome = process.env.BED_MESH_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "bed-mesh-web-"));
  process.env.BED_MESH_HOME = home;
});
afterAll(() => {
  if (prevHome === undefined) delete process.env.BED_MESH_HOME;
  else process.env.BED_MESH_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

function post(path: string, form: FormData) {
  const req = new Request("http://x" + path, { method: "POST", body: form });
  return handleApi(req, new URL(req.url));
}

function photoForm(extra: Record<string, string> = {}) {
  const form = new FormData();
  form.append("image", new Blob([fixtureBytes("test7-phone-backlit.jpg") as Uint8Array<ArrayBuffer>]), "p.jpg");
  form.append("mode", "backlit");
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return form;
}

describe("local web API", () => {
  it("detects corners", async () => {
    const res = await post("/api/detect-corners", photoForm());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.width).toBe(1506);
    expect(body.corners.frontLeft.y).toBeGreaterThan(1500);
  });

  it("corrects, stores history and compares the next iteration", async () => {
    const res = await post("/api/correct", photoForm({ mesh: fixtureText("mesh-test7.cfg"), session: "web" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.mesh).toContain("[bed_mesh auto]");
    expect(body.deltas.length).toBe(16);
    expect(body.cells[14][6].cls).toBe("too_high");
    expect(body.session.iteration).toBe(1);
    expect(atob(body.annotatedPng.slice(0, 8)).charCodeAt(1)).toBe(0x50); // "PNG"

    // second iteration on the corrected mesh -> comparison against iteration 1
    const res2 = await post("/api/correct", photoForm({ mesh: body.mesh, session: "web" }));
    const body2 = await res2.json();
    expect(body2.session.iteration).toBe(2);
    expect(body2.comparison.previousIteration).toBe(1);

    // re-running the same photo on the same mesh replaces iteration 2, not appends
    const res3 = await post("/api/correct", photoForm({ mesh: body.mesh, session: "web" }));
    expect((await res3.json()).session.iteration).toBe(2);

    const hist = await handleApi(new Request("http://x/api/history?session=web"), new URL("http://x/api/history?session=web"));
    const s = await hist.json();
    expect(s.iterations.length).toBe(2);
    expect(s.iterations[0].photo).toMatch(/iter-001-photo\.jpg/);
  });

  it("returns 400 with a message on bad input", async () => {
    const res = await post("/api/correct", photoForm({ mesh: "garbage" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No bed mesh/);
  });

  it("rejects options that would defeat the safety clamp", async () => {
    for (const [k, v] of [["maxDelta", "-1"], ["maxDelta", "0.5"], ["mmPerUnit", "0"]]) {
      const res = await post("/api/correct", photoForm({ mesh: fixtureText("mesh-test7.cfg"), [k]: v }));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain(k);
    }
  });

  it("serves the UI with SPA fallback and only on loopback", async () => {
    const assets = new Map<string, Blob>([
      ["/index.html", new Blob(["<html>ui</html>"], { type: "text/html" })],
      ["/assets/a.js", new Blob(["x"], { type: "text/javascript" })],
    ]);
    const server = startWebServer(assets, 0);
    try {
      expect(server.hostname).toBe("127.0.0.1");
      const base = `http://127.0.0.1:${server.port}`;
      expect(await (await fetch(base + "/")).text()).toBe("<html>ui</html>");
      expect(await (await fetch(base + "/some/route")).text()).toBe("<html>ui</html>");
      expect((await fetch(base + "/assets/missing.js")).status).toBe(404);
      expect((await fetch(base + "/api/info")).status).toBe(200);
      expect((await fetch(base + "/%E0%A4%A")).status).toBe(400);
      // cross-site pages and DNS-rebinding hosts cannot use the API
      expect((await fetch(base + "/api/info", { headers: { origin: "https://evil.example" } })).status).toBe(403);
      expect((await fetch(base + "/api/info", { headers: { origin: "http://localhost:5173" } })).status).toBe(200);
      expect((await fetch(base + "/api/info", { headers: { host: "evil.example" } })).status).toBe(403);
      expect((await fetch(base + "/api/info", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    } finally {
      server.stop(true);
    }
  });

  it("accepts only the allowed host names when served on the LAN", async () => {
    const assets = new Map<string, Blob>([["/index.html", new Blob(["ui"], { type: "text/html" })]]);
    const server = startWebServer(assets, 0, { allowedHosts: ["Printer.LAN", "192.168.1.75"] });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const get = (headers: Record<string, string>) => fetch(base + "/api/info", { headers });
      expect((await get({ host: "printer.lan:3737", origin: "http://printer.lan:3737" })).status).toBe(200);
      expect((await get({ host: "192.168.1.75:3737", "sec-fetch-site": "same-origin" })).status).toBe(200);
      expect((await get({ host: "evil.example" })).status).toBe(403);
      expect((await get({ host: "printer.lan", origin: "https://evil.example" })).status).toBe(403);
      expect((await get({ host: "printer.lan", "sec-fetch-site": "cross-site" })).status).toBe(403);
    } finally {
      server.stop(true);
    }
  });
});
