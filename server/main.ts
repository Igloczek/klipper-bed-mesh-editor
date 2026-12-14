/**
 * CLI entry: `start` (default) serves the local web UI, `mcp` runs the MCP
 * server over stdio. The compiled binary calls `main()` with embedded UI
 * assets; from the repo it serves `dist/` from disk.
 */
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { runMcpStdio } from "./mcp";
import { VERSION } from "./version";
import { startWebServer, type AssetMap } from "./web";

const HELP = `klipper-bed-mesh ${VERSION}

Usage:
  klipper-bed-mesh [start] [--port 3737] [--open]   Serve the local web UI on 127.0.0.1
  klipper-bed-mesh mcp                              Run the MCP server on stdio
  klipper-bed-mesh --version | --help

Environment:
  PORT                 web UI port (default 3737)
  BED_MESH_HOME        where session history is stored (default ~/.klipper-bed-mesh)
  MOONRAKER_URL        enable printer tools in MCP mode, e.g. http://printer.local
  MOONRAKER_SNAPSHOT_URL  webcam snapshot URL (default $MOONRAKER_URL/webcam/?action=snapshot)
`;

export function diskAssets(dir: string): AssetMap {
  const map: AssetMap = new Map();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else map.set("/" + relative(dir, p).split("\\").join("/"), Bun.file(p));
    }
  };
  try {
    walk(dir);
  } catch {
    /* no build yet */
  }
  return map;
}

export async function main(argv: string[], assets?: AssetMap) {
  const args = argv.slice();
  if (args.includes("--version") || args.includes("-v")) {
    console.log(VERSION);
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }
  const cmd = args[0] && !args[0].startsWith("-") ? args.shift()! : "start";
  if (cmd === "mcp") {
    await runMcpStdio();
    return;
  }
  if (cmd !== "start") {
    console.error(`Unknown command "${cmd}"\n\n${HELP}`);
    process.exit(2);
  }
  const portIdx = args.indexOf("--port");
  const port = Number(portIdx >= 0 ? args[portIdx + 1] : (process.env.PORT ?? 3737));
  const ui = assets ?? diskAssets(resolve(import.meta.dir, "../dist"));
  if (!ui.has("/index.html")) {
    console.error("UI not built: run `bun run build` first (or use `bun run start`).");
    process.exit(1);
  }
  const server = startWebServer(ui, port);
  const url = `http://127.0.0.1:${server.port}/`;
  console.log(`klipper-bed-mesh ${VERSION} — web UI at ${url} (Ctrl+C to stop)`);
  if (args.includes("--open")) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" });
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
