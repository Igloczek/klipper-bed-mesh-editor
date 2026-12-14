/**
 * MCP server over stdio. Tools:
 *   correct_mesh, get_history                       (always)
 *   printer_status, get_mesh, capture_bed, apply_mesh (only with MOONRAKER_URL)
 * Nothing here can start a print or send arbitrary G-code.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { formatDeltaGrid } from "@/core/correct";
import { base64ToBytes, bytesToBase64 } from "@/core/image";
import { loadSession, sanitizeSessionName } from "./historyStore";
import { CAPTURE_GCODE, Moonraker } from "./moonraker";
import { describeCorrection, runCorrection } from "./service";
import { VERSION } from "./version";

const point = z.object({ x: z.number(), y: z.number() });

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function text(t: string): { content: Content[] } {
  return { content: [{ type: "text", text: t }] };
}

function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
}

export function createMcpServer(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch) {
  const server = new McpServer({ name: "klipper-bed-mesh", version: VERSION });

  server.registerTool(
    "correct_mesh",
    {
      title: "Correct bed mesh from a test-print photo",
      description: [
        "Analyse a photo of a single-layer bed-levelling test print and return a corrected Klipper bed mesh.",
        "Row 0 of the mesh is the bed FRONT, column 0 the LEFT; a positive delta raises the nozzle.",
        "mode 'backlit': sheet peeled off and held against a white screen (most reliable, what the classifier is tuned on); 'on-bed': photo of the sheet on the PEI plate (less reliable; low-resolution webcam shots are a hint only, confirm with a backlit photo before applying).",
        "rotation: clockwise degrees (0/90/180/270) that put the bed's front edge at the bottom of the photo; flip mirrors left/right.",
        "Returns the corrected [bed_mesh] block, the delta grid, per-cell class/confidence and the path of an annotated PNG (also attached).",
        "Pass `session` to keep an iteration history; later runs compare against it and calibrate mm per badness unit.",
      ].join(" "),
      inputSchema: {
        mesh_text: z.string().describe("The `#*# [bed_mesh <profile>]` block (or the whole printer.cfg)."),
        image_path: z.string().optional().describe("Path to a JPEG/PNG photo."),
        image_base64: z.string().optional().describe("Base64 JPEG/PNG (data: URL prefix allowed)."),
        mode: z.enum(["backlit", "on-bed"]),
        corners: z
          .object({ frontLeft: point, frontRight: point, backRight: point, backLeft: point })
          .optional()
          .describe("Manual sheet corners in image pixels, named by bed position. Skips auto-detection."),
        rotation: z.number().optional().describe("0, 90, 180 or 270"),
        flip: z.boolean().optional(),
        session: z.string().optional().describe("History session name, e.g. 'vyper'."),
        max_delta: z.number().positive().max(0.1).optional().describe("Clamp per iteration, mm (default and maximum 0.10)."),
        mm_per_unit: z.number().positive().max(0.2).optional().describe("mm per badness unit (default 0.02, or calibrated from the session)."),
      },
    },
    async (args) => {
      try {
        if (!args.image_path && !args.image_base64) throw new Error("Provide image_path or image_base64");
        const image = args.image_path ? new Uint8Array(await readFile(args.image_path)) : base64ToBytes(args.image_base64!);
        const res = await runCorrection({
          meshText: args.mesh_text,
          image,
          mode: args.mode,
          corners: args.corners,
          rotation: args.rotation,
          flip: args.flip,
          session: args.session,
          options: { maxDelta: args.max_delta, mmPerUnit: args.mm_per_unit },
        });
        const d = describeCorrection(res);
        const s = d.summary;
        const head = [
          `Corrected mesh [bed_mesh ${d.meshName}] — ${s.tooClose} cells too close (raise), ${s.tooHigh} too high (lower), ${s.ok} OK.`,
          `Max raise +${s.maxRaise.toFixed(3)} mm, max lower ${s.maxLower.toFixed(3)} mm, mm/unit ${d.options.mmPerUnit} (${d.mmPerUnitSource}).`,
          `Corners (${d.cornersSource}): ${JSON.stringify(d.corners)}`,
          `Annotated image: ${d.annotatedImagePath}`,
          d.session ? `Session "${d.session.name}" iteration ${d.session.iteration} saved to ${d.session.file}` : "",
          d.comparison
            ? `Vs iteration ${d.comparison.previousIteration}: ${d.comparison.improved} bad cells improved, ${d.comparison.worsened} not; calibrated mm/unit: ${d.comparison.calibratedMmPerUnit ?? "n/a"} (${d.comparison.samples} samples).`
            : "",
          "",
          "Delta grid (mm):",
          formatDeltaGrid(d.deltas),
          "",
          "Corrected mesh (paste into printer.cfg):",
          d.mesh,
          "",
          "Full JSON:",
          JSON.stringify(d),
        ].filter((l, i, a) => l !== "" || a[i - 1] !== "");
        return {
          content: [
            { type: "text" as const, text: head.join("\n") },
            { type: "image" as const, data: bytesToBase64(res.result.annotatedPng), mimeType: "image/png" },
          ],
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_history",
    {
      title: "Get iteration history",
      description: "Return the stored iterations (meshes, classification, deltas, photo paths) of a correction session.",
      inputSchema: { session: z.string() },
    },
    async ({ session }) => {
      try {
        const s = await loadSession(sanitizeSessionName(session));
        if (!s) return text(`No session "${session}" yet.`);
        return text(JSON.stringify(s));
      } catch (e) {
        return fail(e);
      }
    },
  );

  const moonrakerUrl = env.MOONRAKER_URL;
  if (moonrakerUrl) {
    const mr = new Moonraker(moonrakerUrl, fetchImpl, { snapshotUrl: env.MOONRAKER_SNAPSHOT_URL });

    server.registerTool(
      "printer_status",
      { title: "Printer status", description: "Read-only Klipper/Moonraker status (klippy state, print state, loaded mesh profile).", inputSchema: {} },
      async () => {
        try {
          return text(JSON.stringify(await mr.status()));
        } catch (e) {
          return fail(e);
        }
      },
    );

    server.registerTool(
      "get_mesh",
      {
        title: "Read the bed mesh from printer.cfg",
        description: "Read-only: returns the `#*# [bed_mesh <profile>]` block from printer.cfg via the Moonraker file API.",
        inputSchema: { profile: z.string().optional().describe("Default 'auto'") },
      },
      async ({ profile }) => {
        try {
          const { block, loadedProfile } = await mr.getMesh(profile ?? "auto");
          return text(`${block}\n\n(currently loaded profile: ${loadedProfile || "unknown"})`);
        } catch (e) {
          return fail(e);
        }
      },
    );

    server.registerTool(
      "capture_bed",
      {
        title: "Photograph the bed with the printer webcam",
        description: `Only when the printer is idle. Runs the fixed parking sequence (${CAPTURE_GCODE.join(", ")}) and saves a webcam snapshot. Use the returned path with correct_mesh (mode 'on-bed'). Webcam results are the least reliable: confirm with a backlit phone photo before apply_mesh.`,
        inputSchema: {},
      },
      async () => {
        try {
          const bytes = await mr.captureBed();
          const dir = join(tmpdir(), "klipper-bed-mesh");
          await mkdir(dir, { recursive: true });
          const path = join(dir, `capture-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`);
          await writeFile(path, bytes);
          const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
          return {
            content: [
              { type: "text" as const, text: `Snapshot saved to ${path}` },
              { type: "image" as const, data: bytesToBase64(bytes), mimeType: isJpeg ? "image/jpeg" : "image/png" },
            ],
          };
        } catch (e) {
          return fail(e);
        }
      },
    );

    server.registerTool(
      "apply_mesh",
      {
        title: "Apply a corrected mesh to the printer",
        description:
          "Only when the printer is idle. Only [bed_mesh auto] may be written, and no point may move more than ±0.10 mm from the mesh currently in printer.cfg. Backs up printer.cfg, replaces ONLY the point rows of [bed_mesh auto] (all other lines are kept from the printer copy), uploads it, runs FIRMWARE_RESTART, then G28 (so idle_timeout works again), and verifies the stored auto profile matches. The active profile is reported separately (Klipper may not load one until a print starts).",
        inputSchema: { mesh_text: z.string().describe("The corrected `#*# [bed_mesh auto]` block.") },
      },
      async ({ mesh_text }) => {
        try {
          const r = await mr.applyMesh(mesh_text);
          return text(
            `${r.verified ? "Applied and verified" : "Applied but NOT verified"}: profile "${r.profile}", active "${r.activeProfile}", max point diff ${r.maxDiff}. Backup: config/${r.backup}`,
          );
        } catch (e) {
          return fail(e);
        }
      },
    );
  }
  return server;
}

export async function runMcpStdio() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}
