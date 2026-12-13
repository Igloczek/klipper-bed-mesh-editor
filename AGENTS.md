# Repository Guide (`klipper-bed-mesh-editor`)

## Tooling & Commands
- **Package manager**: `bun` (`bun.lock`). Run `bun install --frozen-lockfile` in fresh worktrees before typechecking/building.
- **Typecheck**: `bunx vue-tsc --noEmit` (strict TypeScript via `tsconfig.app.json` + `tsconfig.node.json`).
- **Build**: `bun run build` (`vite build` -> `dist/`).
- **Unit tests**: `bun test` (tests live in `tests/*.test.ts` because `tsconfig.app.json` covers `src/**/*` without `@types/bun`; `@/*` path aliases still resolve via `tsconfig.json`).

## Architecture & Conventions
- **Framework**: Vue 3 (`<script setup lang="ts">`), Vite, Tailwind CSS v4 (`src/style.css` semantic tokens), and `reka-ui` / `shadcn-vue` primitives under `src/components/ui/` (`badge`, `button`, `card`, `textarea`).
- **Core flow**:
  - `src/utils/meshParser.ts` parses and serializes Klipper `[bed_mesh ...]` blocks (`BedMesh` in `src/types/mesh.ts`).
  - `src/App.vue` coordinates mesh input (`MeshInput.vue`), grid editing (`MeshGrid.vue` + `PointEditor.vue`), photo overlay calibration (`ImageOverlay.vue`), and test sheet STL export (`StlGeneratorModal.vue`).
  - `src/utils/stlGenerator.ts` generates pure client-side binary STLs (12-triangle watertight manifold slab at `Z = 0..height`, centered in X/Y).
- **UI styling**: Use theme tokens (`bg-background`, `bg-card`, `text-foreground`, `text-muted-foreground`, `border-border`, `border-input`) so components work in both light and `.dark` themes.
