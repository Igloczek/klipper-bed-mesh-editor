<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Check, Copy, Download, FileCode, Layers, Loader2, ScanSearch, Upload, X } from "lucide-vue-next";
import { DEFAULT_LADDER, defaultZones, offsetsProblem } from "@/core/ladder/layout";
import { extractMeshBlock, parseMesh } from "@/utils/meshParser";
import {
  ladderAnalyze,
  ladderGenerate,
  ladderPrepare,
  localApiAvailable,
  type LadderAnalyzeResponse,
  type LadderLayoutJson,
  type LadderPrepareResponse,
  type LadderZoneJson,
} from "@/utils/localApi";

const props = defineProps<{ initialMesh: string }>();
const emit = defineEmits<{ close: []; load: [mesh: string] }>();

const LAYOUT_KEY = "bed-mesh-ladder-layout";
const SESSION_KEY = "bed-mesh-session";
function readStore(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStore(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode or quota */
  }
}

const apiOk = ref<boolean | null>(null);
const error = ref<string | null>(null);
const busy = ref<"" | "generate" | "prepare" | "analyze">("");

// 1. generate
const bedX = ref(245);
const bedY = ref(245);
// Binding frame: outer band + a lattice on layer 2 at offset 0 so the ladder peels in one piece.
const frame = ref(true);
const zonesX = ref(defaultZones(245, 245).zonesX);
const zonesY = ref(defaultZones(245, 245).zonesY);
// Zone count follows the bed size (about 80 mm per zone, fewer if the patches would not fit) whenever the bed size
// or the frame toggle changes; it can be edited afterwards.
let syncing = false;
watch(
  [bedX, bedY, frame],
  ([x, y, f]) => {
    if (syncing || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const d = defaultZones(x, y, { frame: f });
    zonesX.value = d.zonesX;
    zonesY.value = d.zonesY;
  },
  { flush: "sync" },
);
const offsetsText = ref(DEFAULT_LADDER.offsets.join(", "));
function storedLayout(): LadderLayoutJson | null {
  try {
    const v = JSON.parse(readStore(LAYOUT_KEY) ?? "null");
    return v && v.kind === "klipper-bed-mesh-ladder" ? v : null;
  } catch {
    return null;
  }
}
const layout = ref<LadderLayoutJson | null>(storedLayout());
function syncFields(v: LadderLayoutJson) {
  syncing = true;
  bedX.value = v.params.bedX;
  bedY.value = v.params.bedY;
  syncing = false;
  zonesX.value = v.params.zonesX;
  zonesY.value = v.params.zonesY;
  offsetsText.value = v.params.offsets.join(", ");
}
if (layout.value) syncFields(layout.value);
watch(layout, (v) => {
  if (!v) return;
  writeStore(LAYOUT_KEY, JSON.stringify(v));
  syncFields(v);
});

const offsets = computed(() =>
  offsetsText.value
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map(Number),
);
const offsetsValid = computed(() => offsets.value.every((v) => Number.isFinite(v) && Math.abs(v) <= 0.2) && offsetsProblem(offsets.value) === null);

function download(data: BlobPart, name: string, type: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function base64Bytes(b64: string) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const baseName = computed(() => (layout.value ? `bed-ladder-${layout.value.params.zonesX}x${layout.value.params.zonesY}` : "bed-ladder"));

async function run<T>(kind: typeof busy.value, fn: () => Promise<T>): Promise<T | undefined> {
  busy.value = kind;
  error.value = null;
  try {
    return await fn();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    return undefined;
  } finally {
    busy.value = "";
  }
}

async function generate() {
  const r = await run("generate", () =>
    ladderGenerate({ bedX: bedX.value, bedY: bedY.value, zonesX: zonesX.value, zonesY: zonesY.value, offsets: offsets.value, frame: frame.value }),
  );
  if (!r) return;
  layout.value = r.layout;
  prepared.value = null;
  analysis.value = null;
  download(base64Bytes(r.threemf) as Uint8Array<ArrayBuffer>, `${baseName.value}.3mf`, "model/3mf");
  download(JSON.stringify(r.layout, null, 1), `${baseName.value}.layout.json`, "application/json");
}

const layoutInput = ref<HTMLInputElement | null>(null);
async function onLayoutFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try {
    const v = JSON.parse(await f.text());
    if (v?.kind !== "klipper-bed-mesh-ladder") throw new Error("Not a ladder layout JSON");
    layout.value = v;
    prepared.value = null;
    analysis.value = null;
    error.value = null;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}

// 2. prepare
const gcodeInput = ref<HTMLInputElement | null>(null);
const gcodeName = ref("");
const prepared = ref<LadderPrepareResponse | null>(null);
async function onGcodeFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (!f || !layout.value) return;
  const lay = layout.value;
  const r = await run("prepare", () => ladderPrepare(f, lay));
  if (!r) return;
  prepared.value = r;
  gcodeName.value = f.name.replace(/\.gcode$/i, "") + ".ladder.gcode";
}
function downloadPrepared() {
  if (prepared.value) download(prepared.value.gcode, gcodeName.value, "text/x-gcode");
}

// 3. analyse
const meshText = ref(props.initialMesh);
const session = ref(readStore(SESSION_KEY) ?? "");
watch(session, (v) => writeStore(SESSION_KEY, v));
// Every point moves by at most 0.02 mm per print anyway (LADDER_MAX_STEP_PER_PRINT); a smaller clamp is allowed.
const maxDelta = ref(0.02);
const photo = ref<File | null>(null);
const photoInput = ref<HTMLInputElement | null>(null);
const analysis = ref<LadderAnalyzeResponse | null>(null);
const copied = ref(false);
const parsedMesh = computed(() => parseMesh(extractMeshBlock(meshText.value) ?? meshText.value));
watch(meshText, () => (analysis.value = null));

function onPhoto(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (!f) return;
  photo.value = f;
  analysis.value = null;
}
async function analyze() {
  if (!photo.value || !layout.value || !parsedMesh.value) return;
  const sent = { photo: photo.value, mesh: meshText.value, layout: layout.value };
  const r = await run("analyze", () =>
    ladderAnalyze({ image: sent.photo, layout: sent.layout, mesh: sent.mesh, session: session.value.trim(), maxDelta: maxDelta.value }),
  );
  if (r && sent.photo === photo.value && sent.mesh === meshText.value && sent.layout === layout.value) analysis.value = r;
}

/** Zones as rows top-down (back of the bed first). */
const zoneRows = computed(() => {
  const a = analysis.value;
  if (!a || !layout.value) return [] as LadderZoneJson[][];
  const { zonesX: nx, zonesY: ny } = layout.value.params;
  return Array.from({ length: ny }, (_, r) =>
    Array.from({ length: nx }, (_, c) => a.zones.find((z) => z.zx === c && z.zy === ny - 1 - r)!),
  );
});
function fmt(v: number) {
  return (v >= 0 ? "+" : "") + v.toFixed(3);
}
function zoneClass(z: LadderZoneJson) {
  if (z.status === "out_of_range") return "border-red-500/50 bg-red-500/10";
  if (z.status === "uncertain") return "border-amber-500/50 bg-amber-500/10";
  return "border-border bg-muted/40";
}
function zoneTitle(z: LadderZoneJson) {
  const parts = [`zone ${z.zx},${z.zy}: ${fmt(z.delta)} mm (${z.status}${z.direction ? ", " + z.direction : ""}${z.edge ? ", at the ladder end" : ""})`];
  parts.push(`confidence ${Math.round(z.confidence * 100)}%, residual ${z.residual}`);
  if (z.gradientFitted) parts.push(`gradient x ${z.gx.toFixed(5)}, y ${z.gy.toFixed(5)} mm/mm`);
  return parts.join(" · ");
}
async function copyMesh() {
  if (!analysis.value) return;
  await navigator.clipboard.writeText(analysis.value.mesh);
  copied.value = true;
  setTimeout(() => (copied.value = false), 2000);
}

onMounted(async () => {
  apiOk.value = await localApiAvailable();
  window.addEventListener("keydown", onKey);
});
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
    t.blur();
    return;
  }
  emit("close");
}

const inputCls =
  "h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-sm text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50";
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-start justify-center p-2 sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ladder-title"
      @click.self="emit('close')"
    >
      <Card class="w-full max-w-5xl shadow-2xl border-border bg-card text-card-foreground my-auto">
        <CardHeader class="pb-3">
          <div class="flex items-start justify-between gap-3">
            <div class="space-y-1">
              <CardTitle id="ladder-title" class="text-lg flex items-center gap-2">
                <Layers class="h-4 w-4 text-primary" />
                <span>Ladder test</span>
              </CardTitle>
              <CardDescription class="text-xs">
                One print measures the Z error per bed zone in mm: each zone is a Latin square of patches printed at different Z
                offsets. Then a uniform sheet with the correction, then a final check: at most three prints.
              </CardDescription>
            </div>
            <Button variant="ghost" size="icon-sm" aria-label="Close ladder test" class="shrink-0 text-muted-foreground hover:text-foreground" @click="emit('close')">
              <X class="h-4 w-4" />
            </Button>
          </div>
        </CardHeader>

        <CardContent class="space-y-4">
          <p
            v-if="apiOk === false"
            class="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
            data-testid="ladder-api-missing"
          >
            The ladder test runs in the local app. Start it with <code class="font-mono">bun run start</code> or the downloaded binary and
            open the printed localhost URL.
          </p>
          <p v-if="error" class="text-xs text-red-400" role="alert">{{ error }}</p>

          <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
            <!-- 1 -->
            <section class="space-y-2 rounded-lg border border-border p-3 min-w-0">
              <h3 class="text-sm font-medium">1 · Generate</h3>
              <div class="grid grid-cols-2 gap-2">
                <label class="space-y-1 text-[11px] text-muted-foreground">Bed X (mm)<input v-model.number="bedX" type="number" min="20" :class="inputCls" /></label>
                <label class="space-y-1 text-[11px] text-muted-foreground">Bed Y (mm)<input v-model.number="bedY" type="number" min="20" :class="inputCls" /></label>
                <label class="space-y-1 text-[11px] text-muted-foreground">Zones X<input v-model.number="zonesX" type="number" min="2" max="12" :class="inputCls" /></label>
                <label class="space-y-1 text-[11px] text-muted-foreground">Zones Y<input v-model.number="zonesY" type="number" min="2" max="12" :class="inputCls" /></label>
              </div>
              <label class="block space-y-1 text-[11px] text-muted-foreground">
                Offsets (mm, + raises the nozzle)
                <input v-model="offsetsText" :class="inputCls" class="font-mono" />
              </label>
              <label class="flex items-center gap-2 text-[11px] text-muted-foreground">
                <input v-model="frame" type="checkbox" class="h-3.5 w-3.5 accent-primary" data-testid="ladder-frame" />
                Binding frame (2 layers, peels in one piece)
              </label>
              <Button class="w-full gap-1.5" size="sm" :disabled="!offsetsValid || !!busy || apiOk === false" data-testid="ladder-generate" @click="generate">
                <Loader2 v-if="busy === 'generate'" class="h-4 w-4 animate-spin" />
                <Download v-else class="h-4 w-4" />
                Download 3MF + layout
              </Button>
              <div class="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span v-if="layout" class="min-w-0 truncate">
                  Layout: {{ layout.params.zonesX }}×{{ layout.params.zonesY }} zones, {{ layout.patches.length }} patches{{ layout.frame ? ", frame" : "" }}
                </span>
                <span v-else>No layout yet.</span>
                <button class="underline shrink-0 ml-auto" @click="layoutInput?.click()">Load .layout.json</button>
                <input ref="layoutInput" type="file" accept="application/json,.json" class="hidden" @change="onLayoutFile" />
              </div>
              <p class="text-[11px] text-muted-foreground">
                Open the 3MF in OrcaSlicer, slice with your usual profiles (Label objects or Exclude objects on) and export the G-code.
              </p>
            </section>

            <!-- 2 -->
            <section class="space-y-2 rounded-lg border border-border p-3 min-w-0">
              <h3 class="text-sm font-medium">2 · Process G-code</h3>
              <p class="text-[11px] text-muted-foreground">
                Adds a <code class="font-mono">SET_GCODE_OFFSET Z_ADJUST=… MOVE=1</code> per patch; every other line is kept. Nothing is sent to
                the printer.
              </p>
              <Button
                variant="outline"
                class="w-full gap-1.5"
                size="sm"
                :disabled="!layout || !!busy || apiOk === false"
                data-testid="ladder-prepare"
                @click="gcodeInput?.click()"
              >
                <Loader2 v-if="busy === 'prepare'" class="h-4 w-4 animate-spin" />
                <FileCode v-else class="h-4 w-4" />
                Choose sliced G-code
              </Button>
              <input ref="gcodeInput" type="file" accept=".gcode,.gco,text/plain" class="hidden" @change="onGcodeFile" />
              <div v-if="prepared" class="space-y-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                <p>
                  {{ prepared.objects.length }} patches labelled ({{ prepared.format === "exclude_object" ? "EXCLUDE_OBJECT" : "comments" }}),
                  {{ prepared.inserted }} offset lines, travel lift {{ prepared.lift }} mm, returns to 0.
                </p>
                <Button size="sm" class="h-7 w-full gap-1.5 text-xs" @click="downloadPrepared">
                  <Download class="h-3.5 w-3.5" /> {{ gcodeName }}
                </Button>
              </div>
              <p class="text-[11px] text-muted-foreground">Print it, peel the sheet and photograph it backlit (Backlight mode), front edge at the bottom.</p>
            </section>

            <!-- 3 -->
            <section class="space-y-2 rounded-lg border border-border p-3 min-w-0">
              <h3 class="text-sm font-medium">3 · Analyse photo</h3>
              <label class="block space-y-1 text-[11px] text-muted-foreground">
                Bed mesh used for the ladder print
                <Textarea v-model="meshText" class="min-h-20 max-h-28 font-mono text-[11px]" placeholder="#*# [bed_mesh auto] …" />
              </label>
              <p v-if="!parsedMesh" class="text-[11px] text-red-400">Paste a `#*# [bed_mesh …]` block.</p>
              <div class="grid grid-cols-2 gap-2">
                <label class="space-y-1 text-[11px] text-muted-foreground">
                  Clamp ± (mm, at most 0.02 per print)
                  <input v-model.number="maxDelta" type="number" min="0.005" max="0.02" step="0.005" :class="inputCls" />
                </label>
                <label class="space-y-1 text-[11px] text-muted-foreground">
                  Session
                  <input v-model="session" :class="inputCls" placeholder="no history" />
                </label>
              </div>
              <div class="flex gap-2">
                <Button variant="outline" size="sm" class="h-8 gap-1.5 text-xs min-w-0 flex-1" @click="photoInput?.click()">
                  <Upload class="h-3.5 w-3.5 shrink-0" />
                  <span class="truncate">{{ photo ? photo.name : "Choose photo" }}</span>
                </Button>
                <input ref="photoInput" type="file" accept="image/jpeg,image/png" class="hidden" @change="onPhoto" />
                <Button
                  size="sm"
                  class="h-8 gap-1.5 text-xs"
                  :disabled="!photo || !layout || !parsedMesh || !!busy || apiOk === false || !(maxDelta > 0 && maxDelta <= 0.2)"
                  data-testid="ladder-analyze"
                  @click="analyze"
                >
                  <Loader2 v-if="busy === 'analyze'" class="h-3.5 w-3.5 animate-spin" />
                  <ScanSearch v-else class="h-3.5 w-3.5" />
                  Analyse
                </Button>
              </div>
            </section>
          </div>

          <div v-if="analysis" class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div class="space-y-2 min-w-0">
              <div class="flex flex-wrap gap-1.5 text-xs">
                <Badge variant="secondary">{{ analysis.summary.ok }}/{{ analysis.summary.zones }} zones OK</Badge>
                <Badge v-if="analysis.summary.outOfRange" variant="secondary" class="bg-red-500/15 text-foreground">
                  {{ analysis.summary.outOfRange }} out of range
                </Badge>
                <Badge v-if="analysis.summary.uncertain" variant="secondary" class="bg-amber-500/15 text-foreground">
                  {{ analysis.summary.uncertain }} uncertain
                </Badge>
                <Badge variant="secondary">{{ fmt(analysis.summary.maxLower) }} … {{ fmt(analysis.summary.maxRaise) }} mm</Badge>
              </div>
              <p v-if="analysis.orientation.margin < 0.05" class="text-xs text-amber-500">
                The orientation mark was not clearly visible; check that the annotated image is not rotated or mirrored.
              </p>
              <p v-if="analysis.suggestion" class="text-xs text-foreground">{{ analysis.suggestion }}</p>
              <span class="text-xs font-medium text-muted-foreground">Zone deltas (mm) — back at top, + raises the nozzle</span>
              <div class="grid gap-1" :style="{ gridTemplateColumns: `repeat(${zoneRows[0]?.length ?? 1}, minmax(0, 1fr))` }">
                <template v-for="(row, r) in zoneRows" :key="r">
                  <div
                    v-for="z in row"
                    :key="`${z.zx}-${z.zy}`"
                    class="rounded-sm border px-1 py-1 text-center tabular-nums text-[11px]"
                    :class="zoneClass(z)"
                    :title="zoneTitle(z)"
                  >
                    <div class="font-medium">{{ z.status === "out_of_range" ? (z.direction === "raise" ? "≥" : "≤") : "" }}{{ fmt(z.delta) }}</div>
                    <div class="text-[10px] text-muted-foreground">{{ Math.round(z.confidence * 100) }}%</div>
                  </div>
                </template>
              </div>
              <img
                :src="'data:image/png;base64,' + analysis.annotatedPng"
                alt="Rectified ladder sheet with colour-coded patches and zone deltas"
                class="w-full rounded-lg border border-border"
              />
              <p class="text-[11px] text-muted-foreground">Orange = too close · Blue = too high · Green = looks right.</p>
            </div>
            <div class="space-y-1.5 min-w-0">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-medium text-muted-foreground">Corrected mesh</span>
                <div class="flex gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    class="h-7 gap-1.5 text-xs"
                    :class="copied ? 'bg-green-500/10 text-green-500 border-green-500/50' : ''"
                    @click="copyMesh"
                  >
                    <component :is="copied ? Check : Copy" class="h-3.5 w-3.5" />
                    {{ copied ? "Copied!" : "Copy" }}
                  </Button>
                  <Button size="sm" class="h-7 text-xs" data-testid="ladder-load" @click="emit('load', analysis.mesh)">Open in editor</Button>
                </div>
              </div>
              <Textarea :model-value="analysis.mesh" readonly class="min-h-64 max-h-[32rem] font-mono text-[11px]" />
              <p v-if="analysis.deltas.flat().some((v) => v !== 0)" class="text-[11px] text-muted-foreground">
                Next: apply it (every point moves by at most 0.02 mm per print), then print another ladder or the uniform test
                sheet and fine-tune with Photo fix.
              </p>
              <p v-else class="text-[11px] text-amber-500">The mesh is unchanged: there is nothing to apply (see the suggestion above).</p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  </Teleport>
</template>
