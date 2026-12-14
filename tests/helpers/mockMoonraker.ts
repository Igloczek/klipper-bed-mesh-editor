/** In-process fake Moonraker. Never talks to a real printer. */
import { extractMeshBlock, parseMesh } from "@/utils/meshParser";

export interface MockState {
  cfg: string;
  printState: string;
  klippy: string;
  scripts: string[];
  copies: { source: string; dest: string }[];
  uploads: { root: string; name: string; text: string }[];
  restarts: number;
  files: Map<string, string>;
  snapshot: Uint8Array;
}

export function startMockMoonraker(cfg: string, snapshot: Uint8Array) {
  const state: MockState = {
    cfg,
    printState: "standby",
    klippy: "ready",
    scripts: [],
    copies: [],
    uploads: [],
    restarts: 0,
    files: new Map(),
    snapshot,
  };
  // Klipper loads the profile from the config at startup.
  let loadedCfg = cfg;
  const ok = (result: unknown) => Response.json({ result });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;
      if (p === "/printer/info") return ok({ state: state.klippy });
      if (p === "/printer/objects/query") {
        const block = extractMeshBlock(loadedCfg, "auto");
        const mesh = block ? parseMesh(block) : null;
        return ok({
          status: {
            print_stats: { state: state.printState },
            idle_timeout: { state: state.printState === "printing" ? "Printing" : "Idle" },
            toolhead: { homed_axes: state.scripts.length ? "xyz" : "" },
            bed_mesh: { profile_name: mesh ? "auto" : "", profiles: mesh ? { auto: { points: mesh.points } } : {} },
          },
        });
      }
      if (p === "/server/files/config/printer.cfg") return new Response(state.cfg);
      if (p === "/printer/gcode/script" && req.method === "POST") {
        const body = (await req.json()) as { script: string };
        state.scripts.push(body.script);
        return ok("ok");
      }
      if (p === "/server/files/copy" && req.method === "POST") {
        const body = (await req.json()) as { source: string; dest: string };
        state.copies.push(body);
        state.files.set(body.dest, state.cfg);
        return ok({ item: { path: body.dest } });
      }
      if (p === "/server/files/upload" && req.method === "POST") {
        const form = await req.formData();
        const file = form.get("file") as File;
        const text = await file.text();
        state.uploads.push({ root: String(form.get("root")), name: file.name, text });
        if (form.get("root") === "config" && file.name === "printer.cfg") state.cfg = text;
        return ok({ item: { path: file.name } });
      }
      if (p === "/printer/firmware_restart" && req.method === "POST") {
        state.restarts++;
        state.klippy = "startup";
        setTimeout(() => {
          loadedCfg = state.cfg;
          state.klippy = "ready";
        }, 30);
        return ok("ok");
      }
      if (p === "/webcam/") return new Response(new Blob([state.snapshot as Uint8Array<ArrayBuffer>]), { headers: { "content-type": "image/jpeg" } });
      return new Response("not found", { status: 404 });
    },
  });
  return { state, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
