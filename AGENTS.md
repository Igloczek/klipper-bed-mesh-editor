# Repository Guide (`klipper-bed-mesh-editor`)

## Tooling & Commands
- **Package manager**: `bun` (`bun.lock`). Run `bun install --frozen-lockfile` in fresh worktrees before typechecking/building.
- **Typecheck**: `bun run typecheck` (`vue-tsc -b`: app + node + `tsconfig.server.json` for `server/`, `scripts/`, `tests/`, `src/core`). Note: plain `bunx vue-tsc --noEmit` checks **nothing** (the root tsconfig is solution-style with `files: []`).
- **Build**: `bun run build` (`vite build` -> `dist/`).
- **Unit tests**: `bun test` (tests live in `tests/*.test.ts`; `@/*` aliases resolve via `tsconfig.json`). Fixture photos and `[bed_mesh auto]` blocks are in `tests/fixtures/`; owner-labelled regions in `tests/helpers/groundTruth.ts`.
- **Local app**: `bun run start` (build + `server/main.ts start`, 127.0.0.1:3737). `bun run dev:server` + `bun run dev` for Vite with `/api` proxied.
- **MCP**: `bun run mcp`; smoke test `bun scripts/mcp-smoke.ts [binary]`.
- **Binaries**: `bun run compile` / `compile:all` (`scripts/compile.ts` builds the UI, generates `build/entry.gen.ts` that embeds every `dist/` file via `import … with { type: "file" }`, then `bun build --compile`). Output in `release/` (gitignored).

## Architecture & Conventions
- **Framework**: Vue 3 (`<script setup lang="ts">`), Vite, Tailwind CSS v4 (`src/style.css` semantic tokens), and `reka-ui` / `shadcn-vue` primitives under `src/components/ui/` (`badge`, `button`, `card`, `textarea`).
- **Core flow (UI)**:
  - `src/utils/meshParser.ts` parses and serializes Klipper `[bed_mesh ...]` blocks (`BedMesh` in `src/types/mesh.ts`); `extractMeshBlock`/`replaceMeshBlock` find/replace one `#*# [bed_mesh <name>]` section in a whole printer.cfg.
  - `src/App.vue` coordinates mesh input (`MeshInput.vue`), grid editing (`MeshGrid.vue` + `PointEditor.vue`), photo overlay calibration (`ImageOverlay.vue`), test sheet STL export (`StlGeneratorModal.vue`) and photo correction (`PhotoCorrection.vue`, talks to the local server via `src/utils/localApi.ts`; it shows a hint when `/api/info` is unreachable).
  - `src/components/BacklightMode.vue` is a full-screen solid-color view (header "Backlight" button) for photographing a peeled test print against the screen; it is mounted with `v-if`, so mount = enter (Fullscreen API on its own root, wake lock, auto-hiding controls) and unmount = cleanup. Leaving browser fullscreen (Esc is swallowed by the browser there) closes the mode via `fullscreenchange`. Presets/persistence live in `src/utils/backlight.ts`.
  - `src/utils/stlGenerator.ts` generates pure client-side binary STLs (12-triangle watertight manifold slab at `Z = 0..height`, centered in X/Y).
- **Photo correction core (`src/core/`, pure, no I/O)**: `image.ts` (jpeg-js/fast-png decode, PNG encode; no native `sharp` so `bun build --compile` works) → `corners.ts` (mask + diagonal extremes, then per-side step-edge refinement; on-bed uses a PEI-texture term so the sheet edge beats the plate edge) → `rectify.ts` (canonical view: bed back at top, front at bottom) → `features.ts` (per mesh point, node-centred windows) → `classify.ts` (signed score: >0 too close/raise, <0 too high/lower; 2× neighbour blend; threshold 0.3) → `deltas.ts` (score × mmPerUnit, smooth, clamp ±0.10, round 0.005) → `annotate.ts`. `correct.ts` orchestrates; `history.ts` builds iteration records and calibrates mm/unit from (current input mesh − previous input mesh).
  - Do **not** import `src/core/correct.ts` (or anything pulling `image.ts`) from Vue components — it drags jpeg-js into the browser bundle. The UI only uses `core/deltas.ts` + `meshParser`.
  - Classifier changes must keep `tests/classify.test.ts` green (≥70% per labelled region, ≥80% overall).
- **Server (`server/`)**: `main.ts` CLI (`start` | `mcp`), `web.ts` (static UI + `/api/*`, loopback only), `mcp.ts` (official MCP SDK, stdio), `service.ts` (correction + session history, files under `BED_MESH_HOME`), `moonraker.ts` (narrow client: fixed G-code sequences only, refuses when printing/paused, edits only the bed_mesh section and verifies the edit is reversible byte-for-byte). Printer tools are registered only when `MOONRAKER_URL` is set. Tests use `tests/helpers/mockMoonraker.ts` — never a real printer.
- **Vercel**: `vercel.json` serves only `redirect/index.html` (static redirect to GitHub Releases, no install/build).
- **Header on phones**: at 390px the header is at its width budget once a mesh is parsed; header buttons drop their text labels below `sm` (the Photo fix button always below `sm`), and the app title text hides below `sm` once a mesh is parsed (keep an `aria-label`).
- **UI styling**: Use theme tokens (`bg-background`, `bg-card`, `text-foreground`, `text-muted-foreground`, `border-border`, `border-input`) so components work in both light and `.dark` themes.
