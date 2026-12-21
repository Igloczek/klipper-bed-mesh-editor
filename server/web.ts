/**
 * Local web server: serves the built Vue UI and a small JSON API backed by the
 * same correction service as the MCP server. Binds to 127.0.0.1 unless
 * `--host` is given (then only the `--allow-host` names reach the API).
 */
import { detectCorners } from "@/core/corners";
import { bytesToBase64, decodeImage } from "@/core/image";
import type { PhotoMode } from "@/core/types";
import { loadSession, sanitizeSessionName } from "./historyStore";
import { describeCorrection, runCorrection } from "./service";
import { describeLadder, generateLadder, loadLayout, runLadderAnalysis } from "./ladder";
import { prepareLadderGcode } from "@/core/ladder/gcode";
import { VERSION } from "./version";

/** URL path ("/index.html", "/assets/x.js") -> file to serve. */
export type AssetMap = Map<string, Blob>;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function mode(v: FormDataEntryValue | null): PhotoMode {
  if (v === "backlit" || v === "on-bed") return v;
  throw new Error("mode must be 'backlit' or 'on-bed'");
}

async function fileBytes(form: FormData, key: string): Promise<Uint8Array> {
  const f = form.get(key);
  if (!f || typeof f === "string") throw new Error(`Missing file field "${key}"`);
  return new Uint8Array(await f.arrayBuffer());
}

function num(v: FormDataEntryValue | null): number | undefined {
  if (v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Not a number: ${v}`);
  return n;
}

export async function handleApi(req: Request, url: URL): Promise<Response> {
  try {
    if (url.pathname === "/api/info") return json({ version: VERSION, local: true });
    if (url.pathname === "/api/detect-corners" && req.method === "POST") {
      const form = await req.formData();
      const img = decodeImage(await fileBytes(form, "image"));
      const corners = detectCorners(img, mode(form.get("mode")), num(form.get("rotation")) ?? 0, form.get("flip") === "true");
      return json({ corners, width: img.width, height: img.height });
    }
    if (url.pathname === "/api/correct" && req.method === "POST") {
      const form = await req.formData();
      const cornersRaw = form.get("corners");
      const res = await runCorrection({
        meshText: String(form.get("mesh") ?? ""),
        image: await fileBytes(form, "image"),
        mode: mode(form.get("mode")),
        corners: typeof cornersRaw === "string" && cornersRaw ? JSON.parse(cornersRaw) : undefined,
        rotation: num(form.get("rotation")),
        flip: form.get("flip") === "true",
        session: (form.get("session") as string | null) || undefined,
        options: { maxDelta: num(form.get("maxDelta")), mmPerUnit: num(form.get("mmPerUnit")) },
      });
      return json({ ...describeCorrection(res), annotatedPng: bytesToBase64(res.result.annotatedPng) });
    }
    if (url.pathname === "/api/ladder/generate" && req.method === "POST") {
      const p = (await req.json()) as Record<string, unknown>;
      const n = (k: string) => (p[k] === undefined || p[k] === null || p[k] === "" ? undefined : Number(p[k]));
      const offsets = Array.isArray(p.offsets) ? p.offsets.map(Number) : undefined;
      const r = await generateLadder({
        bedX: Number(p.bedX),
        bedY: Number(p.bedY),
        zonesX: n("zonesX"),
        zonesY: n("zonesY"),
        offsets,
        layerHeight: n("layerHeight"),
        patchSize: n("patchSize"),
        gap: n("gap"),
        margin: n("margin"),
        // Only true/false (or "true"/"false"); anything else reaches validateParams and is refused.
        frame: p.frame === undefined || p.frame === null ? undefined : p.frame === "true" ? true : p.frame === "false" ? false : (p.frame as boolean),
        band: n("band"),
        strip: n("strip"),
        rib: n("rib"),
        bandCut: n("bandCut"),
      });
      return json({ layout: r.layout, threemf: bytesToBase64(r.threemf) });
    }
    if (url.pathname === "/api/ladder/prepare" && req.method === "POST") {
      // In-memory only: the browser uploads the G-code and downloads the result.
      const form = await req.formData();
      const layout = await loadLayout(layoutObject(form.get("layout")));
      const gcode = new TextDecoder().decode(await fileBytes(form, "gcode"));
      const { gcode: out, ...summary } = prepareLadderGcode(gcode, layout);
      return json({ ...summary, gcode: out });
    }
    if (url.pathname === "/api/ladder/analyze" && req.method === "POST") {
      const form = await req.formData();
      const cornersRaw = form.get("corners");
      const res = await runLadderAnalysis({
        image: await fileBytes(form, "image"),
        layout: layoutObject(form.get("layout")),
        meshText: String(form.get("mesh") ?? ""),
        corners: typeof cornersRaw === "string" && cornersRaw ? JSON.parse(cornersRaw) : undefined,
        maxDelta: num(form.get("maxDelta")),
        session: (form.get("session") as string | null) || undefined,
      });
      return json({ ...describeLadder(res), annotatedPng: bytesToBase64(res.result.annotatedPng!) });
    }
    if (url.pathname === "/api/history" && req.method === "GET") {
      const name = url.searchParams.get("session") ?? "";
      return json(await loadSession(sanitizeSessionName(name)));
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
}

/** The web API takes a layout only as a JSON object (never a server-side path). */
function layoutObject(raw: FormDataEntryValue | null): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(String(raw ?? "null"));
  } catch {
    throw new Error("layout must be the ladder layout JSON object");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("layout must be the ladder layout JSON object");
  return v as Record<string, unknown>;
}

/**
 * The API is for the UI served from this same origin. Refuse cross-site
 * requests (a web page POSTing to 127.0.0.1) and DNS-rebinding hosts.
 */
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * `allowedHosts` adds host names (no port) that may reach the API besides
 * loopback, for a server bound to the LAN (`start --host 0.0.0.0 --allow-host
 * printer.local`). Every other Host header is still refused (DNS rebinding).
 */
export function isLocalRequest(req: Request, url: URL, allowedHosts: readonly string[] = []): boolean {
  const ok = (h: string) => LOCAL_HOSTS.has(h) || allowedHosts.includes(h.toLowerCase());
  const host = req.headers.get("host") ?? url.host;
  if (!ok(host.replace(/:\d+$/, ""))) return false;
  const origin = req.headers.get("origin");
  if (origin !== null) {
    try {
      if (!ok(new URL(origin).hostname)) return false;
    } catch {
      return false; // includes the opaque "null" origin
    }
  }
  const site = req.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

export interface WebServerOptions {
  /** Bind address (default 127.0.0.1). */
  hostname?: string;
  /** Extra Host header names accepted by the API (see `isLocalRequest`). */
  allowedHosts?: readonly string[];
}

export function startWebServer(assets: AssetMap, port: number, opts: WebServerOptions = {}) {
  const allowedHosts = (opts.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
  return Bun.serve({
    hostname: opts.hostname ?? "127.0.0.1",
    port,
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/")) {
        if (!isLocalRequest(req, url, allowedHosts)) return json({ error: "Forbidden: cross-origin request" }, 403);
        return handleApi(req, url);
      }
      let path: string;
      try {
        path = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
      } catch {
        return new Response("Bad request", { status: 400 });
      }
      const file = assets.get(path) ?? (path.includes(".") ? undefined : assets.get("/index.html"));
      if (!file) return new Response("Not found", { status: 404 });
      return new Response(file);
    },
  });
}
