# Klipper Bed Mesh Editor

A local app for tuning a Klipper bed mesh by hand when the probe can't be trusted.

1. Print a one-layer test sheet (the app can generate the STL).
2. Photograph it: **backlit** (peeled off and held against a white screen; the app has a full-screen Backlight mode for this) or **on the bed**.
3. The app finds the sheet, rectifies it to the mesh grid, classifies every mesh point, and returns a corrected `[bed_mesh]` block.

It runs as a **local web UI** and as an **MCP server**, so an AI agent can run the same loop. Everything stays on your machine. Nothing is hosted.

## What the classifier looks for

| Class | Appearance | Correction |
|---|---|---|
| OK | thin, uniform, slightly translucent (grey on the bed) | none |
| too close | thick, opaque, cream ridges; wavy grooves (ploughing). Backlit: darker periodic wavy bands | raise (positive delta) |
| too high | gaps between lines, light leaking through, unfused strands, peeling. Backlit: bright or iridescent speckles | lower (negative delta) |

Orientation: mesh row 0 is the bed **front** (the edge with the logo) and column 0 is the **left**. A positive delta raises the nozzle. Take photos with the bed front at the bottom; if you didn't, use rotate or flip.

Corrections are conservative by default: 0.02 mm per unit of badness, smoothed across neighbouring points, clamped to ±0.10 mm per iteration, and rounded to 0.005 mm. With a **session** name, every iteration is saved: input mesh, photo, classification and deltas. The next run then compares each cell against the change that was actually applied and calibrates mm per unit of badness.

## Install

### Option A: download a binary

Get the file for your platform from [Releases](https://github.com/Igloczek/klipper-bed-mesh-editor/releases/latest):

| Platform | File |
|---|---|
| macOS, Apple Silicon | `klipper-bed-mesh-darwin-arm64` |
| macOS, Intel | `klipper-bed-mesh-darwin-x64` |
| Linux x64 | `klipper-bed-mesh-linux-x64` |
| Windows x64 | `klipper-bed-mesh-windows-x64.exe` |

```sh
chmod +x klipper-bed-mesh-darwin-arm64
xattr -d com.apple.quarantine klipper-bed-mesh-darwin-arm64   # macOS only: the binary is unsigned
./klipper-bed-mesh-darwin-arm64            # web UI at http://127.0.0.1:3737
./klipper-bed-mesh-darwin-arm64 --open     # ...and open the browser
```

### Option B: run from the repo

Requires [Bun](https://bun.sh) 1.2 or later.

```sh
git clone https://github.com/Igloczek/klipper-bed-mesh-editor
cd klipper-bed-mesh-editor
bun install
bun run start          # builds the UI, serves http://127.0.0.1:3737
```

## Web UI

Open the app and click **Photo fix** (or *Analyse a Test Print Photo*), then:

1. Paste the `#*# [bed_mesh auto]` block. A whole `printer.cfg` works too.
2. Choose **Backlit** or **On bed** and pick the photo.
3. Check the detected corners. Drag them if needed; the amber edge marks the bed front.
4. Click **Analyse photo** and review the annotated image (orange = raise, blue = lower).
5. Edit any delta, then **Copy** or download the corrected mesh, or open it in the grid editor.

The existing grid editor, image overlay, Backlight mode and STL generator are all still there.

## MCP server

```sh
klipper-bed-mesh mcp          # or, from the repo: bun run mcp
```

Claude Code:

```sh
claude mcp add bed-mesh -- /path/to/klipper-bed-mesh-darwin-arm64 mcp
# from the repo:
claude mcp add bed-mesh -- bun /path/to/klipper-bed-mesh-editor/server/main.ts mcp
```

Claude Desktop, Cursor, or any client with a JSON config:

```json
{
  "mcpServers": {
    "bed-mesh": {
      "command": "/path/to/klipper-bed-mesh-darwin-arm64",
      "args": ["mcp"],
      "env": { "MOONRAKER_URL": "http://printer.local" }
    }
  }
}
```

### Tools

| Tool | What it does |
|---|---|
| `correct_mesh(mesh_text, image_path \| image_base64, mode, corners?, rotation?, flip?, session?, max_delta?, mm_per_unit?)` | Corrected `[bed_mesh]` block, delta grid, per-cell class and confidence, and the path of an annotated PNG (also attached as an image) |
| `get_history(session)` | Stored iterations of a session |
| `printer_status` * | Read-only Klipper state, print state and loaded mesh profile |
| `get_mesh(profile?)` * | Read-only: the `[bed_mesh]` block from `printer.cfg` via the Moonraker file API |
| `capture_bed` * | Only when idle. Runs `G28`, `G90`, `G1 Z150 F600`, `G1 X-3 Y135 F6000`, `M400`, then saves a webcam snapshot |
| `apply_mesh(mesh_text)` * | Only when idle, only `[bed_mesh auto]`, and no point may move more than ±0.10 mm from the mesh in `printer.cfg`. Backs up `printer.cfg`, replaces **only** the point rows of `[bed_mesh auto]` (every other line is kept from the printer copy), uploads it, runs `FIRMWARE_RESTART`, then `G28` (so `idle_timeout` keeps working), and verifies the stored `auto` profile. The active profile is reported separately, since Klipper may not load one until a print starts |

\* Available only when `MOONRAKER_URL` is set. No tool can start a print, send arbitrary G-code, or change anything in `printer.cfg` outside the point rows of `[bed_mesh auto]`.

**Reliability.** Backlit photos (peeled sheet on a white screen, see Backlight mode) are what the classifier is tuned and tested on. On-bed photos work for strong defects but are less reliable, and low-resolution printer-webcam shots taken by `capture_bed` are the least reliable: treat their result as a hint and confirm with a backlit photo before applying.

### Environment

| Variable | Default | |
|---|---|---|
| `PORT` | `3737` | web UI port (or `--port`) |
| `BED_MESH_HOME` | `~/.klipper-bed-mesh` | session history: `sessions/<name>/session.json` plus photos |
| `MOONRAKER_URL` | – | enables the printer tools |
| `MOONRAKER_SNAPSHOT_URL` | `$MOONRAKER_URL/webcam/?action=snapshot` | webcam snapshot URL |

## Development

```sh
bun install
bun test                      # unit tests, including classifier vs. labelled fixtures
bun run typecheck             # vue-tsc -b (app + server + tests)
bun run dev:server & bun run dev   # Vite UI with /api proxied to the local server
bun scripts/mcp-smoke.ts      # spawn the MCP server, call correct_mesh on a fixture
bun run compile               # binary for this machine -> release/
bun run compile:all           # darwin-arm64, darwin-x64, linux-x64, windows-x64
```

### Release

1. Bump `version` in `package.json`, then run `bun test`, `bun run typecheck` and `bun scripts/mcp-smoke.ts`.
2. Run `bun run compile:all`, then `bun scripts/mcp-smoke.ts ./release/klipper-bed-mesh-darwin-arm64`.
3. `gh release create vX.Y.Z release/* --title vX.Y.Z --notes "..."`

The Vercel project only serves `redirect/index.html`, a static redirect to the releases page. See `vercel.json`.
