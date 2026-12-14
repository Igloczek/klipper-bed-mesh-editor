/**
 * Minimal, deliberately narrow Moonraker client. It can only:
 *  - read status / printer.cfg / bed_mesh,
 *  - run two FIXED G-code sequences (camera parking, post-restart homing),
 *  - replace the `[bed_mesh <profile>]` section of printer.cfg and FIRMWARE_RESTART.
 * There is no way to start a print or send arbitrary G-code through it.
 */
import { extractMeshBlock, parseMesh, replaceMeshBlock, replaceMeshPoints } from "@/utils/meshParser";
import { parseMeshText } from "@/core/correct";

/** Fixed parking sequence before a webcam snapshot (head out of frame, bed level). */
export const CAPTURE_GCODE = ["G28", "G90", "G1 Z150 F600", "G1 X-3 Y135 F6000", "M400"] as const;
/**
 * After FIRMWARE_RESTART Klipper's idle_timeout stays "Idle" and never fires
 * (so the printer is never powered off) until some motion happens: home once.
 */
export const POST_RESTART_GCODE = ["G28"] as const;

/** The only profile apply_mesh may write. */
export const APPLY_PROFILE = "auto";
/** Default max |change| per point that apply_mesh accepts vs the printer.cfg mesh (mm). */
export const APPLY_MAX_STEP = 0.1;
/** Hard cap for an explicit max_delta (ladder corrections), mm. */
export const APPLY_MAX_STEP_CAP = 0.2;

const BUSY_STATES = new Set(["printing", "paused"]);

export interface PrinterStatus {
  klippy: string;
  printState: string;
  idleState: string;
  homedAxes: string;
  meshProfile: string;
  busy: boolean;
}

export class Moonraker {
  constructor(
    readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly opts: { snapshotUrl?: string; restartTimeoutMs?: number; pollMs?: number } = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async req(path: string, init?: RequestInit): Promise<Response> {
    const res = await this.fetchImpl(this.baseUrl + path, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Moonraker ${init?.method ?? "GET"} ${path} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  private async json<T = any>(path: string, init?: RequestInit): Promise<T> {
    const body = (await (await this.req(path, init)).json()) as { result: T };
    return body.result;
  }

  async status(): Promise<PrinterStatus> {
    const info = await this.json<{ state: string }>("/printer/info");
    let printState = "unknown",
      idleState = "unknown",
      homedAxes = "",
      meshProfile = "";
    if (info.state === "ready") {
      const q = await this.json<{ status: any }>("/printer/objects/query?print_stats&idle_timeout&toolhead&bed_mesh");
      printState = q.status.print_stats?.state ?? "unknown";
      idleState = q.status.idle_timeout?.state ?? "unknown";
      homedAxes = q.status.toolhead?.homed_axes ?? "";
      meshProfile = q.status.bed_mesh?.profile_name ?? "";
    }
    const busy = BUSY_STATES.has(printState) || idleState === "Printing";
    return { klippy: info.state, printState, idleState, homedAxes, meshProfile, busy };
  }

  /** Throws unless Klipper is ready and not printing/paused. */
  async assertIdle(action: string) {
    const s = await this.status();
    if (s.klippy !== "ready") throw new Error(`Refusing to ${action}: Klipper is "${s.klippy}", not ready`);
    if (s.busy) throw new Error(`Refusing to ${action}: printer is busy (print_stats=${s.printState}, idle_timeout=${s.idleState})`);
    return s;
  }

  async readConfig(): Promise<string> {
    return (await this.req("/server/files/config/printer.cfg")).text();
  }

  async getMesh(profile = "auto"): Promise<{ block: string; loadedProfile: string }> {
    const cfg = await this.readConfig();
    const block = extractMeshBlock(cfg, profile);
    if (!block) throw new Error(`printer.cfg has no [bed_mesh ${profile}] section`);
    let loadedProfile = "";
    try {
      loadedProfile = (await this.status()).meshProfile;
    } catch {
      /* status is informational only */
    }
    return { block, loadedProfile };
  }

  private async runFixed(lines: readonly string[]) {
    await this.assertIdle("move the printer");
    await this.json("/printer/gcode/script", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ script: lines.join("\n") }),
      signal: AbortSignal.timeout(300_000),
    });
  }

  /** Park the head with the fixed sequence, then grab one webcam snapshot. */
  async captureBed(): Promise<Uint8Array> {
    await this.assertIdle("capture the bed");
    await this.runFixed(CAPTURE_GCODE);
    const url = this.opts.snapshotUrl ?? `${this.baseUrl}/webcam/?action=snapshot`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Webcam snapshot ${url} -> HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /**
   * Replace ONLY the point rows of `[bed_mesh auto]` in printer.cfg (every
   * other line of the section is kept from the printer's own copy), restart the
   * firmware, home once, and verify the stored profile matches.
   */
  async applyMesh(meshText: string, maxStep = APPLY_MAX_STEP) {
    if (typeof maxStep !== "number" || !Number.isFinite(maxStep) || maxStep <= 0 || maxStep > APPLY_MAX_STEP_CAP) {
      throw new Error(`Refusing to apply: max_delta must be in (0, ${APPLY_MAX_STEP_CAP}] mm`);
    }
    const mesh = parseMeshText(meshText);
    if (mesh.name !== APPLY_PROFILE) {
      throw new Error(`Refusing to apply: only [bed_mesh ${APPLY_PROFILE}] may be changed (got [bed_mesh ${mesh.name}])`);
    }
    await this.assertIdle("apply a mesh");
    const original = await this.readConfig();
    const oldBlock = extractMeshBlock(original, APPLY_PROFILE);
    const oldMesh = oldBlock ? parseMesh(oldBlock) : null;
    if (!oldBlock || !oldMesh) throw new Error(`printer.cfg has no [bed_mesh ${APPLY_PROFILE}] section to replace`);
    if (oldMesh.points.length !== mesh.points.length || oldMesh.points.some((row, r) => row.length !== mesh.points[r].length)) {
      throw new Error("New mesh size does not match the mesh in printer.cfg");
    }
    let maxChange = 0;
    for (let r = 0; r < mesh.points.length; r++)
      for (let c = 0; c < mesh.points[r].length; c++)
        maxChange = Math.max(maxChange, Math.abs(mesh.points[r][c] - oldMesh.points[r][c]));
    if (!(maxChange <= maxStep + 1e-6)) {
      throw new Error(
        `Refusing to apply: a point changes by ${maxChange.toFixed(4)} mm (limit ±${maxStep} mm per iteration vs printer.cfg)`,
      );
    }
    const block = replaceMeshPoints(oldBlock, mesh.points);
    const updated = replaceMeshBlock(original, APPLY_PROFILE, block);
    // Safety net: putting the old block back must reproduce the original byte-for-byte.
    if (replaceMeshBlock(updated, APPLY_PROFILE, oldBlock) !== original) {
      throw new Error("Refusing to upload: the edit would touch more than the bed_mesh section");
    }

    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "_");
    const backup = `printer.cfg.bak-${stamp}`;
    await this.json("/server/files/copy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "config/printer.cfg", dest: `config/${backup}` }),
    });
    try {
      // Re-check right before each step that could disturb a print started meanwhile.
      await this.assertIdle("apply a mesh");
      const form = new FormData();
      form.append("root", "config");
      form.append("file", new Blob([updated], { type: "text/plain" }), "printer.cfg");
      await this.req("/server/files/upload", { method: "POST", body: form });

      await this.assertIdle("restart the firmware");
      await this.json("/printer/firmware_restart", { method: "POST" });
      await this.waitReady();
      await this.runFixed(POST_RESTART_GCODE);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`${msg} (backup of the previous printer.cfg: config/${backup})`);
    }

    const q = await this.json<{ status: any }>("/printer/objects/query?bed_mesh");
    const bm = q.status.bed_mesh ?? {};
    const stored = bm.profiles?.[APPLY_PROFILE]?.points as number[][] | undefined;
    let maxDiff = Infinity;
    if (stored && stored.length === mesh.points.length) {
      maxDiff = 0;
      for (let r = 0; r < stored.length; r++)
        for (let c = 0; c < stored[r].length; c++) maxDiff = Math.max(maxDiff, Math.abs(stored[r][c] - mesh.points[r][c]));
    }
    // Klipper may not activate any profile after a restart (print-start macros
    // usually do), so "verified" means the stored profile matches.
    const verified = maxDiff < 1e-5;
    return { backup, profile: APPLY_PROFILE, activeProfile: bm.profile_name ?? "", maxDiff, maxChange, verified };
  }

  private async waitReady() {
    const deadline = Date.now() + (this.opts.restartTimeoutMs ?? 90_000);
    const poll = this.opts.pollMs ?? 1000;
    // First see Klipper leave "ready" (or give it a few polls), so we don't
    // talk to the instance that is still shutting down.
    let sawRestart = false;
    for (let i = 0; i < 5 && !sawRestart; i++) {
      await new Promise((r) => setTimeout(r, poll));
      try {
        sawRestart = (await this.json<{ state: string }>("/printer/info")).state !== "ready";
      } catch {
        sawRestart = true; // Moonraker reports errors while Klippy reconnects
      }
    }
    while (Date.now() < deadline) {
      try {
        const info = await this.json<{ state: string }>("/printer/info");
        if (info.state === "ready") return;
        if (info.state === "error" || info.state === "shutdown") throw new Error(`Klipper is in "${info.state}" after restart`);
      } catch (e) {
        if (e instanceof Error && /after restart/.test(e.message)) throw e;
      }
      await new Promise((r) => setTimeout(r, poll));
    }
    throw new Error("Timed out waiting for Klipper to become ready after FIRMWARE_RESTART");
  }
}
