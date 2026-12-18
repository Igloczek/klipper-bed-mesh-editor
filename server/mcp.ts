/**
 * MCP server over stdio. Tools:
 *   correct_mesh, get_history                                     (always)
 *   generate_coarse_test, analyze_coarse_test                      (always; no printer access)
 *   generate_ladder_test, prepare_ladder_gcode, analyze_ladder    (always; no printer access)
 *   plan_probe, merge_probe, calibrate_probe_offset                (always; plan returns commands for the AGENT, nothing is sent)
 *   printer_status, get_mesh, capture_bed, apply_mesh             (only with MOONRAKER_URL)
 * Nothing here can start a print or send arbitrary G-code.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { formatDeltaGrid, parseMeshText } from "@/core/correct";
import { planProbe, PROBE_DRIFT_WARN, PROBE_GATE_MAX_RANGE, PROBE_GATE_MAX_STDEV, PROBE_GATE_SAMPLES, PROBE_MAX_GLOBAL, VYPER_SEED_OFFSET } from "@/core/probe";
import { runProbeCalibration, runProbeMerge } from "./probe";
import { base64ToBytes, bytesToBase64 } from "@/core/image";
import { loadSession, sanitizeSessionName } from "./historyStore";
import { CAPTURE_GCODE, Moonraker } from "./moonraker";
import { describeCorrection, runCorrection } from "./service";
import { describeLadder, generateCoarse, generateLadder, prepareLadderFile, runCoarseAnalysis, runLadderAnalysis } from "./ladder";
import { COARSE_MAX_OFFSET, DEFAULT_COARSE } from "@/core/ladder/coarse";
import { COARSE_MIN_LINE_ANISOTROPY, COARSE_MIN_PX_PER_MM } from "@/core/ladder/coarseAnalyze";
import { COARSE_FAIL_SAFE_HOP, FAIL_SAFE_HOP, MAX_HEAT_SOAK, MAX_HOP, RAMP_MM, SHORT_TRAVEL_MM, STANDBY_TEMP } from "@/core/ladder/gcode";
import { formatZoneGrid, LADDER_DEFAULT_MAX_DELTA, LADDER_LIMITS, LADDER_MAX_DELTA_CAP, LADDER_MAX_STEP_PER_PRINT } from "@/core/ladder/analyze";
import { LADDER_PROJECT_SETTINGS } from "@/core/ladder/threemf";
import { DEFAULT_LADDER, LADDER_MAX_OFFSET, LADDER_MIN_CLEARANCE } from "@/core/ladder/layout";
import { APPLY_MAX_STEP, APPLY_MAX_STEP_CAP } from "./moonraker";
import { VERSION } from "./version";

/** Heat soak prepare_ladder_gcode adds by default, minutes (the tool cannot tell a warm printer from a cold one). */
const DEFAULT_HEAT_SOAK = 15;
/** The ladder's project-level Orca settings, as `key=value` lists for the tool texts. */
const ladderProjectSettings = () =>
  `process ${Object.entries(LADDER_PROJECT_SETTINGS.process).map(([k, v]) => `${k}=${v}`).join(", ")}; filament ${Object.entries(LADDER_PROJECT_SETTINGS.filament).map(([k, v]) => `${k}=${v}`).join(", ")}`;
const point = z.object({ x: z.number(), y: z.number() });

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function text(t: string): { content: Content[] } {
  return { content: [{ type: "text", text: t }] };
}

function fail(e: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
}

export function createMcpServer(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
  /** Restart polling timings (tests use short ones with the mock Moonraker). */
  moonrakerTiming: { pollMs?: number; restartTimeoutMs?: number } = {},
) {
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

  server.registerTool(
    "generate_ladder_test",
    {
      title: "Generate a ladder test print (3MF + layout)",
      description: [
        "Step 1 of the ladder workflow (measure the Z error per bed zone in ONE print).",
        "Writes a 3MF of one-layer patches forming ONE solid sheet centred on the bed: zones_x × zones_y touching square zones (default fitted to the bed, ~80 mm each: 3×3 on about 205-285 mm), each an N×N Latin square of touching patches",
        "(N = number of offsets, default 4 -> 144 objects on a 245 mm bed, ~40 min in Orca): every offset appears once in every row and column of a zone, so a tilt inside the zone cancels; every zone uses a different square.",
        "By default a binding frame object L_frame (printed at offset 0, two layers: an outer band + narrow strips on every seam in layer 1, the band + wider ribs centred on every seam in layer 2) holds the patches together so the sheet peels as one piece; the band is also the photo border. frame=false gives the v1.1 sheet of touching patches.",
        "Patches are named L_z<zx>_<zy>_r<i>c<j>_<p|m><digits> (e.g. L_z1_2_r3c0_p04 = zone column 1, row 2, patch row 3, column 0, +0.04 mm; rows count from the bed FRONT, columns from the LEFT).",
        "The missing back part of patch r(N-1)c1 in the front-left zone is the orientation fiducial. Also writes the layout JSON (every patch's rectangle in bed mm, zone, position and offset).",
        "Staged calibration (at most 3 prints): if the global Z may be off (head re-mounted, nozzle changed, a print that did not stick), run the coarse Z test first (generate_coarse_test); the ladder measures ±0.06 mm around the current Z.",
        "The 3MF lists the objects in ascending offset (the frame, at 0, in its place): slice with OrcaSlicer's Others > Special mode > Intra-layer order (print_order) = 'As object list' for this project (revert it afterwards; never save presets), so the lowest patches, most likely to stick, print first; prepare_ladder_gcode (fail_safe, the default) checks the order.",
        `Also set for THIS project only (Orca reads only objects from a 3MF; revert afterwards with settings_set reset_all, never save presets): ${ladderProjectSettings()}. reduce_crossing_wall=0 stops travels detouring around every patch (33.6 m -> ~20 m of travel on 245 mm); the filament values let the ~4 mm hop from a patch's wall to its infill go without a retract (its painted seam sits 4 mm from the infill's first corner) and spread the retraction over a 2 mm wipe. The 3MF itself paints seam enforcers (patch front faces, window faces and the band's inner face) and turns brim ears off per object.`,
        "Next: open the 3MF in OrcaSlicer (Orca MCP project_import), slice with the current profiles (layer height and first layer height = layer_height; no saved profile needs to change; 'Label objects' or 'Exclude objects' must be on, they are by default for Klipper),",
        "export G-code, then call prepare_ladder_gcode(gcode_path, layout_path).",
        `Offsets: mm, positive raises the nozzle, |offset| <= ${LADDER_MAX_OFFSET}; choose the step from your Z homing repeatability.`,
      ].join(" "),
      inputSchema: {
        bed_x: z.number().positive().describe("Bed size X in mm (e.g. 245)."),
        bed_y: z.number().positive().describe("Bed size Y in mm."),
        zones_x: z.number().int().min(2).max(12).optional().describe("Default: fitted to the bed (~80 mm zones; 3 on a 245 mm bed, 4×2 on 300×200). More zones = more, smaller patches = a much longer print (first-layer infill on short lines is acceleration-bound)."),
        zones_y: z.number().int().min(2).max(12).optional().describe("Default: fitted to the bed, like zones_x."),
        offsets: z.array(z.number()).min(3).max(9).optional().describe(`Z offsets in mm. Default ${JSON.stringify(DEFAULT_LADDER.offsets)}. At least 3 values, adjacent ones at most 0.05 apart (the reading cannot place the answer inside a wider gap). With the frame (default) the highest offset must be <= layer_height - 0.1 (+0.10 at 0.2 mm), so its second layer clears every patch; use frame: false for higher offsets.`),
        layer_height: z.number().positive().optional().describe(`Strip thickness = first layer height, mm. Default ${DEFAULT_LADDER.layerHeight}.`),
        patch_size: z.number().min(0).optional().describe("Patch side, mm. Default 0 = as large as fits (18.5 mm on a 245 mm bed with 3×3 zones of 4×4, the frame (6.5 mm band) and the default 5 mm margin; 19.58 mm without the frame)."),
        gap: z.number().min(0).max(3).optional().describe(`Gap between zones, mm. Default ${DEFAULT_LADDER.gap}: zones touch, so the ladder is one solid sheet (recommended; separate pieces must be reassembled exactly for the photo). Must be 0 with the frame.`),
        frame: z.boolean().optional().describe("Binding frame (L_frame: band + seam strips + layer-2 ribs at offset 0). Default true; false = v1.1 sheet of touching patches only."),
        band: z.number().min(3).max(20).optional().describe(`Frame: outer band width, mm (min max(3, rib/2 + 1.5); 3.5 with band cuts). Default ${DEFAULT_LADDER.band} (v1.5.3; was 3.5: every loop start on a 3.5 mm band lay within 1.75 mm of the sheet's outer edge).`),
        strip: z.number().min(0.4).max(5).optional().describe(`Frame: layer-1 strip width on every seam, mm. Default ${DEFAULT_LADDER.strip}.`),
        rib: z.number().min(0.8).max(6).optional().describe(`Frame: layer-2 rib width centred on every seam, mm (at least strip + 0.4). Default ${DEFAULT_LADDER.rib} (the 3MF sets the frame's wall lines to rib/2, so two lines fill a rib).`),
        band_cut: z.number().min(0).max(2).optional().describe(`Frame: width of the cuts across the outer band, mm (one per patch cell on each layer, staggered between the layers, so no band line is much longer than a cell: a continuous band of long loops curled on a real print). 0 = continuous band (v1.5.0 and earlier). Default ${DEFAULT_LADDER.bandCut}.`),
        margin: z.number().min(0).optional().describe(`Distance from the bed edge, mm. Default ${DEFAULT_LADDER.margin} (keeps the band off the bed's outermost edge, which is outside the probed mesh).`),
        out_dir: z.string().optional().describe("Directory for the 3MF and layout JSON (default: a new temp directory)."),
      },
    },
    async (a) => {
      try {
        const r = await generateLadder(
          {
            bedX: a.bed_x,
            bedY: a.bed_y,
            zonesX: a.zones_x,
            zonesY: a.zones_y,
            offsets: a.offsets,
            layerHeight: a.layer_height,
            patchSize: a.patch_size,
            gap: a.gap,
            margin: a.margin,
            frame: a.frame,
            band: a.band,
            strip: a.strip,
            rib: a.rib,
            bandCut: a.band_cut,
          },
          { outDir: a.out_dir, write: true },
        );
        const p = r.layout.params;
        return text(
          [
            `Ladder: ${p.zonesX}×${p.zonesY} zones × ${p.offsets.length}×${p.offsets.length} patches, offsets ${JSON.stringify(p.offsets)} = ${r.layout.patches.length} objects, layer ${p.layerHeight} mm.`,
            `3MF: ${r.threemfPath}`,
            `Layout: ${r.layoutPath}`,
            `Sheet covers X ${r.layout.sheet.x0}–${r.layout.sheet.x1}, Y ${r.layout.sheet.y0}–${r.layout.sheet.y1} mm of the ${p.bedX}×${p.bedY} bed (mesh points outside it get the nearest zone's plane).`,
            r.layout.frame
              ? `Frame ${r.layout.frame.name} (offset 0, ${r.layout.frame.height} mm = 2 layers): band ${p.band} mm, strips ${p.strip} mm (layer 1), ribs ${p.rib} mm (layer 2) on every seam; each patch keeps a ${(r.layout.patch - p.rib).toFixed(2)} mm clear interior. Slice with layer height ${p.layerHeight} mm (first layer too).`
              : "No frame (frame=false): touching patches only; the sheet may break apart along the seams when peeled.",
            `Patch ${r.layout.patch} mm; zone ${(r.layout.patch * p.offsets.length).toFixed(1)} mm (each zone a ${p.offsets.length}×${p.offsets.length} Latin square: every offset once per row and column). Fiducial (empty): ${JSON.stringify(r.layout.fiducial)}`,
            "Next: slice the 3MF in OrcaSlicer with the current profiles and Others > Intra-layer order (print_order) = 'As object list' for this project (fail-safe order: lowest offsets first; revert it afterwards), export G-code, then prepare_ladder_gcode(gcode_path, layout).",
            `Project-only Orca settings for this slice (revert afterwards, never save presets): ${ladderProjectSettings()}.`,
            "",
            "Layout JSON:",
            JSON.stringify(r.layout),
          ].join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "prepare_ladder_gcode",
    {
      title: "Inject the ladder's per-patch Z offsets into sliced G-code",
      description: [
        "Step 2 of the ladder workflow. Reads the slicer's G-code (never modified) and writes a NEW file where every ladder patch is printed at its own Z offset.",
        "Only tagged lines are inserted: relative `SET_GCODE_OFFSET Z_ADJUST=<delta>` (so a base offset set by the user or a macro is preserved), short sloped `G1 X Y Z` moves, the optional heat soak, and a header comment.",
        `No Z move where the nozzle stands, wherever the slicer gives room: a lift climbs while moving (on the slicer's wipe right after the extrusion, or over the first ${RAMP_MM} mm of the travel; the offset change without MOVE is applied by that move), and the nozzle comes down over the last ${RAMP_MM} mm of the travel into the start point, only where the whole slope stays at or above everything printed so far (always true in fail-safe order); hops under ${SHORT_TRAVEL_MM} mm at the top of everything printed are not lifted. Where none of that fits (e.g. comment labels before the wipe), MOVE=1 in place as before; the result reports standstillZMoves and slopeMoves.`,
        "Each patch's extrusions run at its offset (set after the travel to it); the slicer's wipe right after a patch stays at that height; once a patch exists, every other travel runs at the lift = max(0, largest offset), so the nozzle never drags through a patch printed higher (also patch -> brim ear -> patch);",
        "other extrusions (brim, skirt, purge) run at 0, set only after the travel to them; unknown commands (macros) between patches run at the lift, so a change is never made downwards in place over a fresh patch.",
        "Firmware retraction, fan, accel and pressure-advance commands are left alone; relative and absolute extrusion are tracked. The cumulative adjustment ends at exactly 0: right before the end G-code's first command the nozzle is lifted in place (upward only), then the final reset follows without MOVE, so PRINT_END runs at the user's own offset (without MOVE, Klipper applies it only on the next absolute Z move, which may not go below the highest patch's Z + the lift; otherwise the reset stays at the end of the file and a warning is returned), every original line is kept byte for byte, and a second pass re-reads the output and re-checks every extrusion, travel and command before the file is written. Refused: extra copies or duplicates (same name, new id) of a patch, and SET_GCODE_OFFSET/RESTORE_GCODE_STATE/M290/G92 after the first patch.",
        `Refuses if the lowest patch would print less than ${LADDER_MIN_CLEARANCE} mm above the bed (first-layer Z from the G-code + most negative offset).`,
        "If the print is CANCELLED, the adjustment in effect stays active in Klipper: run SET_GCODE_OFFSET Z=<usual offset> (normally 0) or FIRMWARE_RESTART before the next print.",
        "Object labels: Klipper EXCLUDE_OBJECT_START/END (Orca 'Exclude objects') or Orca's '; printing object …' comments (Orca 'Label objects').",
        `Fails and writes nothing if labels are missing, an object is unknown, the layout does not match, the offsets would not return to 0, or any |offset| > ${LADDER_MAX_OFFSET}.`,
        `Heat soak (heat_soak_minutes, default ${DEFAULT_HEAT_SOAK}; 0 = none): the patches print in ascending offset, i.e. in time order, so a bed and frame still warming up skew the first (lowest) offsets (a cold start read the -0.06 patches as too high). Inserted before the first extrusion: nozzle at standby (default ${STANDBY_TEMP} °C), G4 one minute at a time, then M109 back to the start G-code's last M104/M109 temperature. The bed keeps the temperature the start G-code set.`,
        `Fail-safe (fail_safe, default true; always on for the coarse test): every travel between objects runs hop (default ${FAIL_SAFE_HOP} mm, ${COARSE_FAIL_SAFE_HOP} mm for the coarse test) above the highest offset instead of at it, so a patch that peeled and curled up is not caught and dragged (Orca's z-hop is often 0 for Klipper profiles); and the patches must be printed in ascending offset (OrcaSlicer: Others > Intra-layer order = 'As object list'; the generated 3MFs list the objects in that order), so a late failure cannot destroy earlier patches: a slice in another order is refused.`,
        "Also takes the coarse Z test layout (generate_coarse_test); it must be sliced as ONE layer at the layout's layer height (default 0.3 mm: set First layer height for that project).",
        "This tool does NOT upload or start anything; uploading and starting the print is up to the caller.",
      ].join(" "),
      inputSchema: {
        gcode_path: z.string().describe("Path of the G-code exported by the slicer."),
        layout: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .describe("The layout from generate_ladder_test or generate_coarse_test: its JSON object/string, the .layout.json path, or the .3mf path."),
        out_path: z.string().optional().describe("Output path (default: <gcode>.ladder.gcode next to the input). Must differ from gcode_path."),
        fail_safe: z.boolean().optional().describe("Default true: travel hop above the highest offset + ascending print order required. false = v1.3 behaviour (travel at the highest offset, any order). Ignored (always on) for the coarse test."),
        hop: z.number().min(0).max(MAX_HOP).optional().describe(`Fail-safe travel hop above the highest offset, mm (default ${FAIL_SAFE_HOP}; coarse test ${COARSE_FAIL_SAFE_HOP}).`),
        heat_soak_minutes: z.number().int().min(0).max(MAX_HEAT_SOAK).optional().describe(`Heat soak before the first extrusion (purge or first object), whole minutes (default ${DEFAULT_HEAT_SOAK}; 0 = none, e.g. when the printer is already warm).`),
        standby_temp: z.number().min(0).max(300).optional().describe(`Nozzle temperature during the heat soak, °C (default ${STANDBY_TEMP}).`),
      },
    },
    async (a) => {
      try {
        const r = await prepareLadderFile(a.gcode_path, a.layout, a.out_path, { failSafe: a.fail_safe ?? true, hop: a.hop, heatSoakMinutes: a.heat_soak_minutes ?? DEFAULT_HEAT_SOAK, standbyTemp: a.standby_temp });
        const byOffset = new Map<number, number>();
        for (const o of r.objects) byOffset.set(o.offset, (byOffset.get(o.offset) ?? 0) + 1);
        return text(
          [
            `Prepared ${r.outPath}`,
            `Labels: ${r.format === "exclude_object" ? "EXCLUDE_OBJECT_START/END" : "'; printing object' comments"}. Objects found: ${r.objects.length} (all ladder patches, each labelled ${[...new Set(r.objects.map((o) => o.segments))].join("/")}×)${r.frameSegments ? `, plus the binding frame L_frame (${r.frameSegments} labelled segments, printed at offset 0; layer 2 runs without lifts once the nozzle is at least the lift above every patch)` : ""}.`,
            `Inserted ${r.inserted} SET_GCODE_OFFSET Z_ADJUST lines (apply per patch, travel lift ${r.lift} mm between patches, base height for other extrusions, final reset without a move ${r.resetBeforeEndGcode ? "before the end G-code" : "at the end of the file"}); cumulative Z_ADJUST returns to 0; max |offset| ${r.maxAbsOffset} mm; first-layer Z ${r.firstLayerZ ?? "not found (layout's layer height used)"}.`,
            `Z changes while moving: ${r.slopeMoves} sloped G1 moves; Z moves where the nozzle stands after the first patch: ${r.standstillZMoves}.`,
            r.heatSoakTemps
              ? `Heat soak: ${r.heatSoakMinutes} min before the first extrusion, nozzle at ${r.heatSoakTemps.standby} °C, then back to ${r.heatSoakTemps.print} °C (adds ${r.heatSoakMinutes} min + reheating to the print time).`
              : "No heat soak (heat_soak_minutes 0): if the printer started cold, the first (lowest) offsets print on a bed still warming up.",
            "If the print is cancelled, run SET_GCODE_OFFSET Z=<usual offset> (normally 0) or FIRMWARE_RESTART before the next print.",
            ...(r.settingsWarnings.length
              ? [`WARNING: sliced without the ladder's project settings (${r.settingsWarnings.join("; ")}): expect longer travels and more retract/prime blobs; set ${ladderProjectSettings()} for this project, slice again, and revert them afterwards.`]
              : []),
            ...(r.format === "exclude_object"
              ? ["The file uses EXCLUDE_OBJECT_* commands: if printer.cfg has no [exclude_object] section, Klipper prints harmless 'Unknown command' messages for them (the print and the offsets are unaffected); add an empty [exclude_object] section to printer.cfg to silence them (and to be able to cancel single patches)."]
              : []),
            ...(!r.resetBeforeEndGcode && r.lift > 0 ? [`The end G-code runs at the lift (+${r.lift} mm); the final reset (Z_ADJUST=-${r.lift}, no MOVE) is the file's last line. If the end G-code or PRINT_END macro sets an absolute SET_GCODE_OFFSET Z=, the offset is ${-r.lift} mm off after the print: run SET_GCODE_OFFSET Z=<usual offset> (normally 0) before the next print.`] : []),
            r.failSafe
              ? `Fail-safe: travels between objects at +${r.lift} mm (${r.hop} mm above the highest offset); patches print in ascending offset (${r.printOrder.length} checked: ${r.printOrder[0]} first, ${r.printOrder[r.printOrder.length - 1]} last).`
              : "Fail-safe off: travel at the highest offset, print order not checked.",
            `Patches per offset: ${[...byOffset].map(([o, n]) => `${o >= 0 ? "+" : ""}${o}: ${n}`).join(", ")}`,
            "",
            "JSON:",
            JSON.stringify(r),
          ].join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "generate_coarse_test",
    {
      title: "Generate the coarse Z test (3MF + layout)",
      description: [
        "Print 1 of the staged calibration (coarse -> ladder -> verify, at most 3 prints): measures the printer's GLOBAL Z error over a wide range in one quick (~3 min), fail-safe print.",
        `Single-layer patches with gaps in the bed centre, one per offset (default ${JSON.stringify(DEFAULT_COARSE.offsets)} mm relative to the current Z), printed from the lowest offset to the highest, each one whole before the next.`,
        "Linked (links, default true): neighbouring patches whose offsets differ by 0.03 … layer − 0.1 mm get one small tab, part of the HIGHER patch (printed later), crossing the gap onto the lower one's edge, so the test peels off as ONE sheet that can be held against a screen. The ascending print order and the travel lifts keep it fail-safe; a higher patch dragged off can still pull at a neighbour's edge through its tab. links: false gives loose patches: photograph those on the bed only.",
        "The four corner patches are the four lowest offsets (most likely to stick: they define the photo outline); the lowest one, front-left, misses its inner corner (orientation fiducial).",
        `Default layer ${DEFAULT_COARSE.layerHeight} mm (thin enough to be sensitive, thick enough that the lowest patch is commanded at least 0.08 mm above the bed: layer + lowest offset ≥ 0.08; |offset| ≤ ${COARSE_MAX_OFFSET}).`,
        "Orca warns that the tabs make the objects' paths conflict: expected, the tab is meant to land on the lower patch.",
        "Next: OrcaSlicer project_import of the 3MF; for THIS project set First layer height (initial_layer_print_height) to the layout's layer height and Others > Intra-layer order (print_order) = 'As object list' (revert both afterwards; never save presets); slice, export G-code;",
        `prepare_ladder_gcode(gcode_path, layout) (always fail-safe: travel hop, order checked; heat soak ${DEFAULT_HEAT_SOAK} min by default); print; photograph; analyze_coarse_test.`,
      ].join(" "),
      inputSchema: {
        bed_x: z.number().positive().describe("Bed size X in mm (e.g. 245)."),
        bed_y: z.number().positive().describe("Bed size Y in mm."),
        offsets: z.array(z.number()).min(4).max(16).optional().describe(`Z offsets in mm (positive raises the nozzle), one patch each. Default ${JSON.stringify(DEFAULT_COARSE.offsets)}.`),
        layer_height: z.number().positive().optional().describe(`Layer (= first layer) height to slice with, mm. Default ${DEFAULT_COARSE.layerHeight}.`),
        patch_size: z.number().positive().optional().describe(`Patch side, mm. Default ${DEFAULT_COARSE.patchSize}.`),
        gap: z.number().positive().optional().describe(`Gap between patches, mm. Default ${DEFAULT_COARSE.gap}.`),
        links: z.boolean().optional().describe("Default true: tabs link the patches into one peelable sheet. false = loose patches (v1.4.0)."),
        out_dir: z.string().optional().describe("Directory for the 3MF and layout JSON (default: a new temp directory)."),
      },
    },
    async (a) => {
      try {
        const r = await generateCoarse(
          { bedX: a.bed_x, bedY: a.bed_y, offsets: a.offsets, layerHeight: a.layer_height, patchSize: a.patch_size, gap: a.gap, links: a.links },
          { outDir: a.out_dir, write: true },
        );
        const l = r.layout;
        return text(
          [
            `Coarse Z test: ${l.patches.length} patches (${l.cols}×${l.rows} grid, ${l.params.patchSize} mm, ${l.params.gap} mm gaps), offsets ${JSON.stringify(l.params.offsets)} mm, layer ${l.params.layerHeight} mm; block X ${l.block.x0}–${l.block.x1}, Y ${l.block.y0}–${l.block.y1}.`,
            `3MF: ${r.threemfPath}`,
            `Layout: ${r.layoutPath}`,
            `Print order (= 3MF object order): ${l.patches.map((p) => p.name).join(", ")}.`,
            `Slice: First layer height ${l.params.layerHeight} mm and Intra-layer order 'As object list' for this project only; then prepare_ladder_gcode(gcode_path, layout).`,
            `Photo: either a sharp photo of the bed straight from above, close enough that the extrusion lines show (at least ${COARSE_MIN_PX_PER_MM} px per mm: a phone filling the frame with the block; a printer camera snapshot is usually too coarse) with the corners of the block (outer corners of the four corner patches), or peel the sheet in one piece and hold it flat against a bright screen (Backlight mode), front edge down.`,
            "",
            "Layout JSON:",
            JSON.stringify(l),
          ].join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "analyze_coarse_test",
    {
      title: "Analyse a coarse Z test photo: global Z correction",
      description: [
        "Reads a photo of the coarse Z test and returns the best global offset, what to change and a confidence.",
        "mode 'backlit': the peeled sheet held flat against a bright screen, front edge down (corners detected automatically, a 180°/mirrored photo is corrected by the fiducial); 'on-bed': a sharp top-down photo of the bed, corners required.",
        `Reading: the right patch is the SMOOTHEST one. Too high shows separated extrusion lines (and wavy, pulled-in edges), too close shows squish ridges/grooves; the line texture (measured across the lines, against the texture along them) rises on both sides of the right offset. Missing (< 30% left) or torn (< 75%) patches above the smoothest one count as too high; below it they are left out (welded/torn when too close).`,
        `It refuses (uncertain, no action) rather than guess when the lines are not resolved (< ${COARSE_MIN_PX_PER_MM} px per mm on the patches) or the texture is not line-shaped (bed sparkle, JPEG noise: anisotropy < ${COARSE_MIN_LINE_ANISOTROPY}). The result's resolution field says which.`,
        "Action: [stepper_z] position_endstop by −correction (raising position_endstop lowers the nozzle), or shift the whole mesh by +correction (returned when mesh_text is given), or SET_GCODE_OFFSET Z_ADJUST for a quick check. |correction| < 0.025: no change, go on with the ladder.",
        "out_of_range: the right patch lies beyond the tested range; the correction is a lower bound: apply it and run the coarse test again.",
      ].join(" "),
      inputSchema: {
        image_path: z.string().optional().describe("Path to a JPEG/PNG photo."),
        image_base64: z.string().optional().describe("Base64 JPEG/PNG (data: URL prefix allowed)."),
        layout: z.union([z.string(), z.record(z.string(), z.unknown())]).describe("The layout from generate_coarse_test: JSON object/string, .layout.json path or the coarse .3mf path."),
        mode: z.enum(["backlit", "on-bed"]).describe("backlit (patches on a bright screen) or on-bed (camera/photo of the bed; corners required)."),
        mesh_text: z.string().optional().describe("The active `#*# [bed_mesh <profile>]` block: returned shifted by the correction (for apply_mesh)."),
        corners: z
          .object({ frontLeft: point, frontRight: point, backRight: point, backLeft: point })
          .optional()
          .describe("Image pixels of the block's outer corners (outer corners of the four corner patches), named by bed position. Required on-bed."),
        rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional().describe("Automatic corners: clockwise degrees (0/90/180/270) that put the bed front at the bottom of the photo."),
        flip: z.boolean().optional().describe("Automatic corners: the photo is mirrored left/right."),
      },
    },
    async (a) => {
      try {
        if (!a.image_path && !a.image_base64) throw new Error("Provide image_path or image_base64");
        const image = a.image_path ? new Uint8Array(await readFile(a.image_path)) : base64ToBytes(a.image_base64!);
        const res = await runCoarseAnalysis({ image, layout: a.layout, mode: a.mode, meshText: a.mesh_text, corners: a.corners, rotation: a.rotation, flip: a.flip });
        const r = res.result;
        const { annotatedPng: _png, ...json } = r;
        const lines = [
          `Coarse Z: best offset ${r.bestOffset >= 0 ? "+" : ""}${r.bestOffset.toFixed(3)} mm, status ${r.status}${r.direction ? ` (${r.direction})` : ""}, confidence ${r.confidence}; nozzle ${r.nozzle}.`,
          `Action: ${r.action.text}`,
          `position_endstop delta ${r.action.positionEndstopDelta >= 0 ? "+" : ""}${r.action.positionEndstopDelta.toFixed(3)} mm; mesh shift ${r.action.correction >= 0 ? "+" : ""}${r.action.correction.toFixed(3)} mm${r.action.atLeast ? " (at least)" : ""}.`,
          `Patches (line texture, lowest = smoothest): ${r.patches.map((p) => `${p.offset >= 0 ? "+" : ""}${p.offset.toFixed(2)} ${p.state === "present" ? (p.texture !== undefined ? p.texture.toFixed(1) : "?") : p.state}${p.ignored ? " (left out)" : ""}`).join(" | ")}`,
          `Photo: ${r.resolution.pxPerMm} px/mm, line anisotropy ${r.resolution.anisotropy}${r.resolution.readable ? "" : " (not readable)"}.`,
          `Corners (${r.cornersSource}): ${JSON.stringify(r.corners)}${r.orientation.note ? `; ${r.orientation.note}` : ""}.`,
          r.suggestion ? `Notes: ${r.suggestion}` : "",
          `Annotated image: ${res.annotatedPath}`,
          r.mesh ? `\nShifted mesh (apply with apply_mesh(mesh_text, max_delta: ${Math.min(APPLY_MAX_STEP_CAP, Math.max(APPLY_MAX_STEP, Math.ceil(Math.abs(r.action.correction) * 100) / 100))}); larger shifts: position_endstop):\n${r.mesh}` : "",
          "",
          "Full JSON:",
          JSON.stringify(json),
        ].filter((l) => l !== "");
        return {
          content: [
            { type: "text" as const, text: lines.join("\n") },
            { type: "image" as const, data: bytesToBase64(r.annotatedPng!), mimeType: "image/png" },
          ],
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "analyze_ladder",
    {
      title: "Analyse a ladder test photo and correct the mesh",
      description: [
        "Step 3 of the ladder workflow. Photo of the peeled ladder sheet held BACKLIT against a white screen (Backlight mode). Finds the sheet, uses the fiducial for rotation/mirroring,",
        "reads every patch's extrusion-line texture (v1.5.4): the right offset is the SMOOTHEST one; too high shows unmerged lines with the screen between them, too close a thin over-squished film (it leaks light too: brightness alone is NOT a sign of too high) with ridges. Per zone the per-offset median texture is fitted with one minimum (V-refined between offsets): that offset is the zone's delta; offsets whose patches are all missing count as rougher than anything read, but the read patches alone must show the rise; every offset read as right must be solid plastic (not see-through, not brighter than the plastic); a zone whose texture is not one valley is not read. A global shift needs every zone readable, beyond the same end, no patch missing, every offset's patches agreeing within 3× in texture and every end patch smoother than the neighbouring offset; its 'at least' is that neighbouring read offset (default ladder: 0.02). When every readable zone is beyond the same end but no global shift is given, the mesh is left unchanged and the coarse Z test is suggested. The photo needs at least 4 px per mm on the sheet (the sheet spanning ~1000 px; more is better), else nothing is read.",
        "One value per zone (no in-zone gradient; neighbouring zones are blended). A zone where every offset is about equally rough (a rise under ~1.4×) is uncertain: the nozzle may be far off, run the coarse test.",
        "Sign convention: if a patch printed at offset o looks right, the nozzle there is too close by o, so the mesh delta is +o (positive raises the nozzle).",
        "Zones whose smoothest offset is the ladder's end, with a clear step down to it, are reported 'out_of_range' with a direction (and get the ladder's limit); a wider ladder is then suggested. Zones that cannot be read (too little contrast) are 'uncertain' and get no correction.",
        `The zone planes are blended continuously onto the mesh points (a point never takes a neighbouring zone's sign; an uncertain zone's points get 0), capped at ±${LADDER_MAX_STEP_PER_PRINT} mm per print (and ±max_delta, default ${LADDER_DEFAULT_MAX_DELTA}, max ${LADDER_MAX_DELTA_CAP}) and rounded to 0.005 mm: a zone that needs more is reported as capped; apply, print another ladder and analyse again.`,
        LADDER_LIMITS,
        "Returns the corrected mesh, the delta grid, per-zone delta/confidence/status and an annotated PNG (also attached). The mesh must be the one that was loaded when the ladder was printed.",
        `To apply: apply_mesh(mesh_text) — every point moves by at most ${LADDER_MAX_STEP_PER_PRINT} mm per print. When the mesh is unchanged (global shift, partial reading, nothing read) there is nothing to apply.`,
        "Fail-safe reading: a patch that is missing, detached or see-through counts as 'not right' at its offset (too high or too close, the texture of the other offsets decides which) when no other patch of its offset in the zone could be read; zones that can be read still give a correction.",
        "Global shift: when every readable zone lies beyond the ladder on the same side, the printer's global Z is off: globalShift is returned as a diagnosis (direction, and the nearest offset that read rougher), with NO local correction (deltas 0, mesh unchanged) and NO position_endstop value: measure the global Z with the coarse test, then print the ladder again. A zone whose smoothest offsets reach the ladder's LOW end is never lowered (a see-through film is smooth too): it is uncertain.",
      ].join(" "),
      inputSchema: {
        image_path: z.string().optional().describe("Path to a JPEG/PNG photo."),
        image_base64: z.string().optional().describe("Base64 JPEG/PNG (data: URL prefix allowed)."),
        layout: z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .describe("The layout from generate_ladder_test: JSON object/string, .layout.json path or ladder .3mf path."),
        mesh_text: z.string().describe("The `#*# [bed_mesh <profile>]` block (or whole printer.cfg) that was active for the ladder print."),
        corners: z
          .object({ frontLeft: point, frontRight: point, backRight: point, backLeft: point })
          .optional()
          .describe("Manual sheet corners in image pixels, named by bed position. Skips auto-detection; they are still checked against the fiducial, and if it is not clearly where they put it (rotated, mirrored or shifted corners) every zone is reported uncertain."),
        max_delta: z.number().positive().max(LADDER_MAX_DELTA_CAP).optional().describe(`Clamp, mm (default ${LADDER_DEFAULT_MAX_DELTA}); every point moves by at most ${LADDER_MAX_STEP_PER_PRINT} mm per print whatever this is, so only a smaller value changes anything.`),
        session: z.string().optional().describe("History session name; also stores the ladder's mm-per-unit calibration, which correct_mesh uses for later BACKLIT photos in this session."),
      },
    },
    async (a) => {
      try {
        if (!a.image_path && !a.image_base64) throw new Error("Provide image_path or image_base64");
        const image = a.image_path ? new Uint8Array(await readFile(a.image_path)) : base64ToBytes(a.image_base64!);
        const res = await runLadderAnalysis({
          image,
          layout: a.layout,
          meshText: a.mesh_text,
          corners: a.corners,
          maxDelta: a.max_delta,
          session: a.session,
        });
        const d = describeLadder(res);
        const s = d.summary;
        const head = [
          `Corrected mesh [bed_mesh ${d.meshName}] — ${s.ok}/${s.zones} zones OK, ${s.outOfRange} out of range, ${s.uncertain} uncertain.`,
          `Max raise +${s.maxRaise.toFixed(3)} mm, max lower ${s.maxLower.toFixed(3)} mm (capped at ±${Math.min(d.options.maxDelta, LADDER_MAX_STEP_PER_PRINT)} per print).`,
          `Corners (${d.cornersSource}): ${JSON.stringify(d.corners)}; fiducial score ${d.orientation.score}, margin ${d.orientation.margin}${d.orientation.agreesWithCorners ? "" : " — WARNING: the fiducial is not where these corners put it (rotated, mirrored or shifted?)"}.`,
          d.registration
            ? d.registration.applied
              ? `Frame lattice: ${d.registration.found}/${d.registration.expected} ribs found; scoring windows re-registered (corners were off by up to ${d.registration.maxShiftMm} mm, fit residual ${d.registration.residualMm} mm).`
              : `WARNING: frame lattice not found (${d.registration.note}).`
            : "",
          d.cornersSource === "auto" && d.orientation.margin < 0.05 ? "WARNING: orientation is ambiguous (fiducial not clearly visible); check the annotated image or pass corners." : "",
          d.globalShift ? `GLOBAL SHIFT: nozzle too ${d.globalShift.direction === "lower" ? "high" : "close"} everywhere by at least ${Math.abs(d.globalShift.atLeast).toFixed(3)} mm ; no local correction and no position_endstop value: measure it with the coarse Z test.` : "",
          d.suggestion ? `Suggestion: ${d.suggestion}` : "",
          d.mmPerUnit ? `Measured mm per uniform-sheet badness unit: ${d.mmPerUnit}${d.session ? " (stored in the session for correct_mesh)" : ""}.` : "",
          `Annotated image: ${d.annotatedImagePath}`,
          d.session ? `Session "${d.session.name}" ladder ${d.session.ladder} saved to ${d.session.file}` : "",
          "",
          "Zone deltas (mm):",
          formatZoneGrid(res.layout, res.result.zones),
          "",
          "Mesh delta grid (mm):",
          formatDeltaGrid(d.deltas),
          "",
          // Council round 12: an unchanged mesh was still offered for apply_mesh (an upload and a firmware restart for nothing).
          d.deltas.flat().some((v) => v !== 0)
            ? `Corrected mesh (apply with apply_mesh(mesh_text, max_delta: ${Math.max(Math.abs(s.maxRaise), Math.abs(s.maxLower)) > APPLY_MAX_STEP ? Math.min(APPLY_MAX_STEP_CAP, Math.ceil(Math.max(Math.abs(s.maxRaise), Math.abs(s.maxLower)) * 100) / 100) : APPLY_MAX_STEP})):`
            : "Mesh unchanged (no correction from this ladder): do NOT apply it; see the suggestion above.",
          d.mesh,
          "",
          "Full JSON:",
          JSON.stringify(d),
        ].filter((l, i, arr) => l !== "" || arr[i - 1] !== "");
        return {
          content: [
            { type: "text" as const, text: head.join("\n") },
            { type: "image" as const, data: bytesToBase64(res.result.annotatedPng!), mimeType: "image/png" },
          ],
        };
      } catch (e) {
        return fail(e);
      }
    },
  );

  const probePoint = z.object({ x: z.number(), y: z.number(), z: z.number() });
  const gateSchema = z.object({ range: z.number().nonnegative(), stdev: z.number().nonnegative() });
  const fmt = (v: number) => (v > 0 ? "+" : "") + v.toFixed(3);

  server.registerTool(
    "plan_probe",
    {
      title: "Plan the probe pre-step (points + commands for the agent)",
      description: [
        "Step 1 of the staged calibration (probe pre-step -> fine ladder -> verify): plan a probe run with the printer's own nozzle probe.",
        `Returns probe points (default 5x5, inset inside the mesh bounds, moved off keep-out rectangles) and the exact Klipper commands for YOU (the agent) to send in order: G28, BED_MESH_CLEAR, the gate PROBE_ACCURACY SAMPLES=${PROBE_GATE_SAMPLES} at the centre, then G1 X.. Y.. / PROBE / G1 Z.. per point, and BED_MESH_PROFILE LOAD at the end.`,
        `Stop after the gate when its range > ${PROBE_GATE_MAX_RANGE} or standard deviation > ${PROBE_GATE_MAX_STDEV}: clean the nozzle (plastic on it gave a 2.37 mm range) and repeat; if it keeps failing, use the coarse test print (generate_coarse_test) instead.`,
        "The nozzle must be clean and cold, the bed at printing temperature and empty. This tool sends nothing to the printer.",
        "Then pass the console replies to merge_probe.",
      ].join(" "),
      inputSchema: {
        bed_x: z.number().positive(),
        bed_y: z.number().positive(),
        mesh_min: z.object({ x: z.number(), y: z.number() }).optional().describe("mesh_min; omitted: taken from mesh_text"),
        mesh_max: z.object({ x: z.number(), y: z.number() }).optional().describe("mesh_max; omitted: taken from mesh_text"),
        mesh_text: z.string().optional().describe("The [bed_mesh] block (or printer.cfg) to take the mesh bounds from."),
        count_x: z.number().int().min(2).max(9).optional().describe("Probe columns (default 5)"),
        count_y: z.number().int().min(2).max(9).optional().describe("Probe rows (default 5)"),
        inset: z.number().min(0).optional().describe("Inset from the mesh bounds, mm (default 10)"),
        keep_out: z.array(z.object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() })).optional().describe("Bed rectangles to avoid (clips, a damaged spot), bed mm"),
        bed_temp: z.number().min(0).max(120).optional().describe("Add M190 S<temp> (wait for the bed) after BED_MESH_CLEAR"),
        profile: z.string().optional().describe("Mesh profile to load again at the end (default 'auto')"),
        lift_z: z.number().min(2).max(20).optional().describe("Safe Z between points, mm (default 5)"),
      },
    },
    async (a) => {
      try {
        let meshMin = a.mesh_min;
        let meshMax = a.mesh_max;
        if (!meshMin || !meshMax) {
          if (!a.mesh_text) throw new Error("Pass mesh_min and mesh_max, or mesh_text to take them from");
          const m = parseMeshText(a.mesh_text);
          meshMin ??= { x: m.minX, y: m.minY };
          meshMax ??= { x: m.maxX, y: m.maxY };
        }
        const plan = planProbe({ bedX: a.bed_x, bedY: a.bed_y, meshMin, meshMax, countX: a.count_x, countY: a.count_y, inset: a.inset, keepOut: a.keep_out, bedTemp: a.bed_temp, profile: a.profile, liftZ: a.lift_z });
        return text(
          [
            `Probe plan: gate at (${plan.gate.x}, ${plan.gate.y}), ${plan.points.length} points${plan.moved.length ? `, ${plan.moved.length} moved off keep-outs` : ""}${plan.dropped.length ? `, ${plan.dropped.length} dropped` : ""}.`,
            ...plan.notes.map((n) => `- ${n}`),
            "",
            "Commands (send in order; this tool sends nothing):",
            plan.script,
            "",
            "JSON:",
            JSON.stringify({ gate: plan.gate, points: plan.points, moved: plan.moved, dropped: plan.dropped }),
          ].join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "merge_probe",
    {
      title: "Merge probe results into the mesh (global offset + smooth shape)",
      description: [
        "After plan_probe's commands: refuse unless the gate (PROBE_ACCURACY) passed, then compare each probe reading with the current mesh through the calibrated probe↔mesh offset (probe − mesh, trigger overtravel; the session's latest calibration, or pass offset).",
        "Returns (a) the global correction (+ raises the nozzle) as a [stepper_z] position_endstop change (raising position_endstop lowers the nozzle), (b) a smooth low-order shape correction of the mesh (constant/plane/quadratic, each step kept only if an F-test at 1% says it is more than noise; no extrapolation beyond the probed area; clamped to ±0.10 per point) and the corrected mesh, (c) residual statistics.",
        `Refuses (no recommendation) when the global correction would exceed ±${PROBE_MAX_GLOBAL} mm (a wrong or stale offset; measure with the coarse test print instead) and when an explicit offset differs from the session's calibration by more than ${PROBE_DRIFT_WARN} mm.`,
        "Apply the mesh with apply_mesh (or paste it) AND the position_endstop change; or use mesh_with_global and leave position_endstop (apply_mesh then needs max_delta ≥ the largest change; a uniform shift does nothing when [bed_mesh] sets zero_reference_position). Then print the fine ladder (generate_ladder_test), which only has to fix ~±0.06 mm.",
        "Pass probe_log (the console text, oldest first: the PROBE_ACCURACY run and the PROBE replies) or points + gate. The gate's own samples are not points; only PROBE readings after the LAST PROBE_ACCURACY count; repeated readings at one X,Y are merged by median. Assumes a nozzle probe (no x/y offset). With session, the run is kept in the printer's history.",
      ].join(" "),
      inputSchema: {
        mesh_text: z.string().describe("The current [bed_mesh] block (or printer.cfg)."),
        profile: z.string().optional().describe("Mesh profile in mesh_text (default: the first [bed_mesh] block; the plan reloads 'auto')."),
        probe_log: z.string().optional().describe("Klipper console text with the PROBE and PROBE_ACCURACY replies."),
        points: z.array(probePoint).optional().describe("Probe readings (bed mm, z mm); overrides probe_log's."),
        gate: gateSchema.optional().describe("PROBE_ACCURACY range and standard deviation; overrides probe_log's."),
        offset: z.number().min(-2).max(2).optional().describe("probe − mesh, mm (e.g. -0.309); default: the session's latest calibration."),
        session: z.string().optional().describe("Printer session name (e.g. 'vyper'): offset history and run log."),
        max_range: z.number().positive().max(0.1).optional().describe(`Gate limit for the range (default ${PROBE_GATE_MAX_RANGE})`),
        max_stdev: z.number().positive().max(0.05).optional().describe(`Gate limit for the standard deviation (default ${PROBE_GATE_MAX_STDEV})`),
        max_model: z.enum(["constant", "plane", "quadratic"]).optional().describe("Most complex shape allowed (default quadratic)"),
      },
    },
    async (a) => {
      try {
        const r = await runProbeMerge({ meshText: a.mesh_text, profile: a.profile, probeLog: a.probe_log, points: a.points, gate: a.gate, offset: a.offset, session: a.session, maxRange: a.max_range, maxStdev: a.max_stdev, maxModel: a.max_model });
        const { mesh, meshWithGlobal, ...json } = r;
        if (r.status !== "ok") return text([`REFUSED: ${r.reason}.`, "No change: do not apply anything from this run.", "", "JSON:", JSON.stringify(json)].join("\n"));
        return text(
          [
            `Global: correction ${fmt(r.globalCorrection)} mm -> [stepper_z] position_endstop ${fmt(r.positionEndstopDelta)} mm (raising position_endstop lowers the nozzle; SAVE/RESTART, then home).`,
            `Shape: ${r.model} (kept by the F-test), max |delta| ${Math.max(...r.shapeDeltas.flat().map(Math.abs)).toFixed(3)} mm${r.clamped ? `, ${r.clamped} point(s) clamped` : ""}.`,
            `Points: ${r.stats.used}/${r.stats.n} used, spread ${r.stats.spreadRms} mm rms around the global, ${r.stats.fitRms} mm rms around the surface (max ${r.stats.maxResidual}); gate range ${r.stats.gateRange}, stdev ${r.stats.gateStdev}.`,
            `Offset ${r.offset} (${r.offsetSource}${r.offsetRecord ? `, calibrated ${r.offsetRecord.timestamp}` : ""}).`,
            ...r.warnings.map((w) => `WARNING: ${w}`),
            r.session ? `Session "${r.session.name}" probe run ${r.session.run} saved to ${r.session.file}` : "",
            "",
            "Mesh with the shape correction (use WITH the position_endstop change):",
            mesh ?? "",
            "",
            "Or, leaving position_endstop as it is, the mesh with the global correction included:",
            meshWithGlobal ?? "",
            "",
            "JSON:",
            JSON.stringify(json),
          ].join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "calibrate_probe_offset",
    {
      title: "Calibrate the probe↔mesh offset (and keep its history)",
      description: [
        "Record the printer's probe↔mesh offset (probe − mesh: the strain gauge triggers after a little overtravel) in the printer's session history.",
        `From probe points on a TRUSTED mesh (right after a fine-ladder pass, same conditions as plan_probe: clean cold nozzle, bed at temperature, BED_MESH_CLEAR) with a passing PROBE_ACCURACY gate (required), or a known value via offset (seed for the Anycubic Vyper only: ${VYPER_SEED_OFFSET}, measured 2026-12-17 at 6 points, ±0.043).`,
        `Flags a drift > ${PROBE_DRIFT_WARN} mm from the history's median: the probe is then not stable enough to trust merge_probe's global correction.`,
      ].join(" "),
      inputSchema: {
        session: z.string().describe("Printer session name (e.g. 'vyper')."),
        mesh_text: z.string().optional().describe("The trusted [bed_mesh] block; not needed when every point carries its mesh value."),
        profile: z.string().optional().describe("Mesh profile in mesh_text (default: the first [bed_mesh] block)."),
        gate: gateSchema.optional().describe("PROBE_ACCURACY range and standard deviation (required with points unless probe_log has them)."),
        max_range: z.number().positive().max(0.1).optional(),
        max_stdev: z.number().positive().max(0.05).optional(),
        points: z.array(probePoint.extend({ mesh: z.number().optional() })).optional().describe("Probe readings, optionally with the mesh value at each."),
        probe_log: z.string().optional().describe("Klipper console text with 'probe at X,Y is z=Z' lines."),
        offset: z.number().min(-2).max(2).optional().describe("Record this offset directly (no points)."),
        note: z.string().max(200).optional(),
      },
    },
    async (a) => {
      try {
        const r = await runProbeCalibration({ session: a.session, meshText: a.mesh_text, profile: a.profile, points: a.points, gate: a.gate, probeLog: a.probe_log, offset: a.offset, note: a.note, maxRange: a.max_range, maxStdev: a.max_stdev });
        return text(
          [
            `Probe offset ${r.record.offset} mm (${r.record.source}${r.record.sd !== null ? `, ±${r.record.sd} sd over ${r.record.n} points` : ""}) recorded in session "${r.session.name}" (${r.history.length} calibration(s)).`,
            r.drift.reference !== null ? `History median ${r.drift.reference}, drift ${fmt(r.drift.drift!)} mm.` : "First calibration for this printer.",
            ...(r.calibration?.warnings ?? []).map((w) => `WARNING: ${w}`),
            r.drift.warning ? `WARNING: ${r.drift.warning}` : "",
            `Saved to ${r.session.file}`,
            "",
            "JSON:",
            JSON.stringify(r),
          ]
            .filter(Boolean)
            .join("\n"),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  const moonrakerUrl = env.MOONRAKER_URL;
  if (moonrakerUrl) {
    const mr = new Moonraker(moonrakerUrl, fetchImpl, { snapshotUrl: env.MOONRAKER_SNAPSHOT_URL, ...moonrakerTiming });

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
        description: `Only when the printer is idle. Only [bed_mesh auto] may be written, and no point may move more than ±max_delta (default ${APPLY_MAX_STEP} mm, hard cap ${APPLY_MAX_STEP_CAP} mm; pass a larger max_delta only for an analyze_ladder correction) from the mesh currently in printer.cfg. Backs up printer.cfg, replaces ONLY the point rows of [bed_mesh auto] (all other lines are kept from the printer copy), uploads it, runs FIRMWARE_RESTART, then G28 (so idle_timeout works again), and verifies the stored auto profile matches. The active profile is reported separately (Klipper may not load one until a print starts).`,
        inputSchema: {
          mesh_text: z.string().describe("The corrected `#*# [bed_mesh auto]` block."),
          max_delta: z
            .number()
            .positive()
            .max(APPLY_MAX_STEP_CAP)
            .optional()
            .describe(`Largest allowed |change| per point vs printer.cfg, mm. Default ${APPLY_MAX_STEP}, hard cap ${APPLY_MAX_STEP_CAP}.`),
        },
      },
      async ({ mesh_text, max_delta }) => {
        try {
          const r = await mr.applyMesh(mesh_text, max_delta ?? APPLY_MAX_STEP);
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
