<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Camera, Check, Copy, Download, FlipHorizontal, Layers, Loader2, RotateCw, ScanSearch, Upload, X } from "lucide-vue-next";
import type { SheetCorners, Point } from "@/core/geometry";
import type { PhotoMode } from "@/core/types";
import { applyDeltas } from "@/core/deltas";
import { extractMeshBlock, parseMesh, serializeMesh } from "@/utils/meshParser";
import { correct, detectCorners, localApiAvailable, type CorrectionResponse } from "@/utils/localApi";

const props = defineProps<{ initialMesh: string }>();
const emit = defineEmits<{ close: []; load: [mesh: string]; ladder: [] }>();

const SESSION_KEY = "bed-mesh-session";
const MODE_KEY = "bed-mesh-photo-mode";

function readStore(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function writeStore(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

const apiOk = ref<boolean | null>(null);
const meshText = ref(props.initialMesh);
const photo = ref<File | null>(null);
const photoUrl = ref<string | null>(null);
const imgSize = ref({ width: 0, height: 0 });
const mode = ref<PhotoMode>(readStore(MODE_KEY, "backlit") === "on-bed" ? "on-bed" : "backlit");
const rotation = ref(0);
const flip = ref(false);
const session = ref(readStore(SESSION_KEY, ""));
const corners = ref<SheetCorners | null>(null);
const busy = ref<"" | "detect" | "correct">("");
const error = ref<string | null>(null);
const result = ref<CorrectionResponse | null>(null);
const deltas = ref<number[][]>([]);
const copied = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const svgRef = ref<SVGSVGElement | null>(null);

watch(mode, (v) => writeStore(MODE_KEY, v));
watch(session, (v) => writeStore(SESSION_KEY, v));

onMounted(async () => {
  apiOk.value = await localApiAvailable();
  window.addEventListener("keydown", onKey);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  if (photoUrl.value) URL.revokeObjectURL(photoUrl.value);
});
function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  // Esc in a text field only leaves the field, it does not discard the dialog.
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
    t.blur();
    return;
  }
  emit("close");
}

const parsedMesh = computed(() => {
  const block = extractMeshBlock(meshText.value) ?? meshText.value;
  return parseMesh(block);
});

async function setPhoto(file: File) {
  if (!file.type.startsWith("image/")) {
    error.value = "Please choose a JPEG or PNG photo.";
    return;
  }
  if (photoUrl.value) URL.revokeObjectURL(photoUrl.value);
  photo.value = file;
  photoUrl.value = URL.createObjectURL(file);
  result.value = null;
  corners.value = null;
  await runDetect();
}

function onFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) setPhoto(f);
}
function onDrop(e: DragEvent) {
  e.preventDefault();
  const f = e.dataTransfer?.files[0];
  if (f) setPhoto(f);
}

let detectSeq = 0;
async function runDetect() {
  if (!photo.value) return;
  const seq = ++detectSeq;
  busy.value = "detect";
  error.value = null;
  try {
    const r = await detectCorners({ image: photo.value, mode: mode.value, rotation: rotation.value, flip: flip.value });
    if (seq !== detectSeq) return; // a newer photo/mode/orientation superseded this request
    corners.value = r.corners;
    imgSize.value = { width: r.width, height: r.height };
    result.value = null;
  } catch (e) {
    if (seq === detectSeq) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (seq === detectSeq) busy.value = "";
  }
}

// A result belongs to the mesh it was computed from.
watch(meshText, () => {
  result.value = null;
});

let correctSeq = 0;
async function runCorrect() {
  if (!photo.value || !parsedMesh.value) return;
  const seq = ++correctSeq;
  const sent = { photo: photo.value, mesh: meshText.value };
  busy.value = "correct";
  error.value = null;
  try {
    const r = await correct({
      image: photo.value,
      mode: mode.value,
      rotation: rotation.value,
      flip: flip.value,
      mesh: meshText.value,
      corners: corners.value,
      session: session.value.trim(),
    });
    // Drop the answer if the photo or mesh changed while it was computed.
    if (seq !== correctSeq || sent.photo !== photo.value || sent.mesh !== meshText.value) return;
    result.value = r;
    deltas.value = r.deltas.map((row) => row.slice());
  } catch (e) {
    if (seq === correctSeq) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (seq === correctSeq) busy.value = "";
  }
}

function rotate() {
  if (busy.value) return;
  rotation.value = (rotation.value + 90) % 360;
  runDetect();
}
function toggleFlip() {
  if (busy.value) return;
  flip.value = !flip.value;
  runDetect();
}
function setMode(m: PhotoMode) {
  if (mode.value === m || busy.value) return;
  mode.value = m;
  runDetect();
}

// --- corner dragging (SVG in image pixel coordinates) ---
const CORNER_KEYS = ["frontLeft", "frontRight", "backRight", "backLeft"] as const;
const CORNER_LABEL: Record<(typeof CORNER_KEYS)[number], string> = {
  frontLeft: "FL",
  frontRight: "FR",
  backRight: "BR",
  backLeft: "BL",
};
const dragging = ref<(typeof CORNER_KEYS)[number] | null>(null);
const handleR = computed(() => Math.max(imgSize.value.width, imgSize.value.height) * 0.014);
const quadPoints = computed(() =>
  corners.value ? CORNER_KEYS.map((k) => `${corners.value![k].x},${corners.value![k].y}`).join(" ") : "",
);
/** Front edge highlighted so orientation mistakes are obvious. */
const frontEdge = computed(() => (corners.value ? [corners.value.frontLeft, corners.value.frontRight] : null));

function toImage(e: PointerEvent): Point | null {
  const svg = svgRef.value;
  const ctm = svg?.getScreenCTM();
  if (!svg || !ctm) return null;
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
  return {
    x: Math.max(0, Math.min(imgSize.value.width, p.x)),
    y: Math.max(0, Math.min(imgSize.value.height, p.y)),
  };
}
function startDrag(k: (typeof CORNER_KEYS)[number], e: PointerEvent) {
  dragging.value = k;
  (e.target as Element).setPointerCapture?.(e.pointerId);
}
function onMove(e: PointerEvent) {
  if (!dragging.value || !corners.value) return;
  const p = toImage(e);
  if (p) corners.value = { ...corners.value, [dragging.value]: p };
}
function endDrag() {
  if (dragging.value) result.value = null;
  dragging.value = null;
}

// --- results ---
const correctedMesh = computed(() => {
  if (!result.value || !parsedMesh.value) return "";
  try {
    return serializeMesh(applyDeltas(parsedMesh.value, deltas.value));
  } catch {
    return "";
  }
});
const edited = computed(
  () => !!result.value && deltas.value.some((row, r) => row.some((d, c) => d !== result.value!.deltas[r][c])),
);
const rowsTopDown = computed(() => deltas.value.map((_, i) => deltas.value.length - 1 - i));

function setDelta(r: number, c: number, v: string) {
  const n = Number(v);
  deltas.value[r][c] = Number.isFinite(n) ? Math.max(-0.5, Math.min(0.5, n)) : 0;
}
function cellClass(r: number, c: number) {
  const cls = result.value?.cells[r]?.[c]?.cls;
  if (cls === "too_close") return "bg-orange-500/20 border-orange-500/40";
  if (cls === "too_high") return "bg-blue-500/20 border-blue-500/40";
  return "bg-muted/40 border-border";
}
function cellTitle(r: number, c: number) {
  const cell = result.value?.cells[r]?.[c];
  if (!cell) return "";
  const name = cell.cls === "too_close" ? "too close → raise" : cell.cls === "too_high" ? "too high → lower" : "OK";
  return `row ${r}, col ${c}: ${name} (confidence ${Math.round(cell.confidence * 100)}%, score ${cell.score})`;
}

async function copyMesh() {
  await navigator.clipboard.writeText(correctedMesh.value);
  copied.value = true;
  setTimeout(() => (copied.value = false), 2000);
}
function downloadMesh() {
  const blob = new Blob([correctedMesh.value + "\n"], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `bed_mesh_${result.value?.meshName ?? "auto"}_corrected.cfg`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-start justify-center p-2 sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="photo-correction-title"
      @click.self="emit('close')"
    >
      <Card class="w-full max-w-6xl shadow-2xl border-border bg-card text-card-foreground my-auto">
        <CardHeader class="pb-3">
          <div class="flex items-start justify-between gap-3">
            <div class="space-y-1">
              <CardTitle id="photo-correction-title" class="text-lg flex items-center gap-2">
                <Camera class="h-4 w-4 text-primary" />
                <span>Correct mesh from a photo</span>
              </CardTitle>
              <CardDescription class="text-xs">
                Photograph your single-layer test print, check the detected sheet corners, and get per-point deltas.
                Row 0 is the bed front (logo edge), column 0 the left; + raises the nozzle.
              </CardDescription>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <Button
                variant="outline"
                size="sm"
                class="h-7 gap-1.5 px-2.5 text-xs"
                data-testid="open-ladder"
                title="Measure the Z error per zone in one print (ladder test)"
                aria-label="Ladder test"
                @click="emit('ladder')"
              >
                <Layers class="h-3.5 w-3.5" />
                <span>Ladder test</span>
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Close photo correction"
                class="shrink-0 text-muted-foreground hover:text-foreground"
                @click="emit('close')"
              >
                <X class="h-4 w-4" />
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent class="space-y-4">
          <p
            v-if="apiOk === false"
            class="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground"
            data-testid="photo-api-missing"
          >
            Photo analysis runs in the local app. Start it with <code class="font-mono">bun run start</code> or the
            downloaded binary and open the printed localhost URL.
          </p>

          <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4">
            <!-- Inputs -->
            <div class="space-y-3 min-w-0">
              <div class="space-y-1.5">
                <label class="text-xs font-medium text-muted-foreground" for="pc-mesh">Bed mesh</label>
                <Textarea
                  id="pc-mesh"
                  v-model="meshText"
                  class="min-h-28 max-h-40 font-mono text-[11px]"
                  placeholder="#*# [bed_mesh auto] …"
                />
                <p v-if="!parsedMesh" class="text-xs text-red-400">Paste a `#*# [bed_mesh …]` block.</p>
                <p v-else class="text-[11px] text-muted-foreground">
                  [bed_mesh {{ parsedMesh.name }}] · {{ parsedMesh.points[0].length }}×{{ parsedMesh.points.length }} points
                </p>
              </div>

              <div class="space-y-1.5">
                <span class="text-xs font-medium text-muted-foreground">Photo mode</span>
                <div class="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Photo mode">
                  <Button
                    v-for="m in ['backlit', 'on-bed'] as const"
                    :key="m"
                    role="radio"
                    :aria-checked="mode === m"
                    :variant="mode === m ? 'secondary' : 'outline'"
                    size="sm"
                    class="h-auto py-1.5 flex-col items-start gap-0 text-left whitespace-normal"
                    :disabled="!!busy"
                    @click="setMode(m)"
                  >
                    <span class="text-xs font-medium">{{ m === "backlit" ? "Backlit" : "On bed" }}</span>
                    <span class="text-[10px] font-normal text-muted-foreground leading-tight">
                      {{ m === "backlit" ? "Peeled sheet on a white screen (most reliable)" : "Sheet still on the PEI plate (less reliable)" }}
                    </span>
                  </Button>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" class="h-8 gap-1.5 text-xs" @click="fileInput?.click()">
                  <Upload class="h-3.5 w-3.5" />
                  {{ photo ? "Change photo" : "Choose photo" }}
                </Button>
                <input ref="fileInput" type="file" accept="image/jpeg,image/png" class="hidden" @change="onFile" />
                <Button
                  variant="outline"
                  size="sm"
                  class="h-8 gap-1.5 text-xs"
                  :disabled="!photo || !!busy"
                  title="Rotate until the bed's front edge is at the bottom"
                  @click="rotate"
                >
                  <RotateCw class="h-3.5 w-3.5" /> {{ rotation }}°
                </Button>
                <Button
                  :variant="flip ? 'secondary' : 'outline'"
                  size="sm"
                  class="h-8 gap-1.5 text-xs"
                  :disabled="!photo || !!busy"
                  :aria-pressed="flip"
                  title="Mirror left/right (sheet photographed from its underside)"
                  @click="toggleFlip"
                >
                  <FlipHorizontal class="h-3.5 w-3.5" /> Flip
                </Button>
              </div>

              <div class="space-y-1.5">
                <label class="text-xs font-medium text-muted-foreground" for="pc-session">
                  History session <span class="font-normal">(optional, e.g. “vyper”)</span>
                </label>
                <input
                  id="pc-session"
                  v-model="session"
                  class="h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-sm text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  placeholder="no history"
                />
              </div>

              <Button
                class="w-full gap-1.5"
                :disabled="!photo || !parsedMesh || !corners || !!busy || apiOk === false"
                data-testid="photo-analyse"
                @click="runCorrect"
              >
                <Loader2 v-if="busy === 'correct'" class="h-4 w-4 animate-spin" />
                <ScanSearch v-else class="h-4 w-4" />
                Analyse photo
              </Button>
              <p v-if="error" class="text-xs text-red-400" role="alert">{{ error }}</p>

              <div v-if="result" class="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                <div class="flex flex-wrap gap-1.5">
                  <Badge variant="secondary" class="bg-orange-500/15 text-foreground">{{ result.summary.tooClose }} too close</Badge>
                  <Badge variant="secondary" class="bg-blue-500/15 text-foreground">{{ result.summary.tooHigh }} too high</Badge>
                  <Badge variant="secondary">{{ result.summary.ok }} OK</Badge>
                </div>
                <p class="text-muted-foreground">
                  {{ result.options.mmPerUnit }} mm per unit ({{ result.mmPerUnitSource }}), clamp ±{{ result.options.maxDelta }} mm
                </p>
                <p v-if="result.comparison" class="text-muted-foreground">
                  vs iteration {{ result.comparison.previousIteration }}: {{ result.comparison.improved }} bad cells improved,
                  {{ result.comparison.worsened }} did not
                </p>
                <p v-if="result.session" class="text-muted-foreground">
                  Saved as iteration {{ result.session.iteration }} of “{{ result.session.name }}”
                </p>
              </div>
            </div>

            <!-- Photo / annotated result -->
            <div class="min-w-0">
              <div
                v-if="!photoUrl"
                class="flex h-72 lg:h-full min-h-72 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border text-muted-foreground cursor-pointer"
                @click="fileInput?.click()"
                @dragover.prevent
                @drop="onDrop"
              >
                <Upload class="h-6 w-6" />
                <span class="text-sm">Drop a photo of the test print here</span>
                <span class="text-[11px]">Bed front edge at the bottom of the photo</span>
              </div>
              <div v-else-if="result" class="space-y-1">
                <img
                  :src="'data:image/png;base64,' + result.annotatedPng"
                  alt="Rectified sheet with colour-coded cells and deltas"
                  class="w-full rounded-lg border border-border"
                />
                <p class="text-[11px] text-muted-foreground">
                  Orange = too close (raise) · Blue = too high (lower). Drag-adjust corners by
                  <button class="underline" @click="result = null">going back to the photo</button>.
                </p>
              </div>
              <div v-else class="relative rounded-lg border border-border overflow-hidden bg-muted/30" @dragover.prevent @drop="onDrop">
                <svg
                  v-if="imgSize.width"
                  ref="svgRef"
                  :viewBox="`0 0 ${imgSize.width} ${imgSize.height}`"
                  class="block w-full h-auto max-h-[70vh] touch-none select-none"
                  @pointermove="onMove"
                  @pointerup="endDrag"
                  @pointercancel="endDrag"
                >
                  <image :href="photoUrl" x="0" y="0" :width="imgSize.width" :height="imgSize.height" />
                  <template v-if="corners">
                    <polygon :points="quadPoints" fill="rgba(56,189,248,0.12)" stroke="#38bdf8" :stroke-width="handleR / 4" />
                    <line
                      v-if="frontEdge"
                      :x1="frontEdge[0].x"
                      :y1="frontEdge[0].y"
                      :x2="frontEdge[1].x"
                      :y2="frontEdge[1].y"
                      stroke="#f59e0b"
                      :stroke-width="handleR / 2"
                    />
                    <g v-for="k in CORNER_KEYS" :key="k" class="cursor-grab" @pointerdown.prevent="startDrag(k, $event)">
                      <circle :cx="corners[k].x" :cy="corners[k].y" :r="handleR" fill="rgba(56,189,248,0.35)" stroke="#fff" :stroke-width="handleR / 5" />
                      <text
                        :x="corners[k].x"
                        :y="corners[k].y - handleR * 1.4"
                        text-anchor="middle"
                        :font-size="handleR * 1.3"
                        fill="#fff"
                        stroke="#000"
                        :stroke-width="handleR / 10"
                        paint-order="stroke"
                      >
                        {{ CORNER_LABEL[k] }}
                      </text>
                    </g>
                  </template>
                </svg>
                <div v-else class="flex h-72 items-center justify-center text-sm text-muted-foreground">
                  <Loader2 class="h-4 w-4 animate-spin mr-2" /> Detecting sheet…
                </div>
                <p class="px-2 py-1.5 text-[11px] text-muted-foreground border-t border-border">
                  Drag the corners onto the sheet. The amber edge is the bed front (FL = front-left).
                </p>
              </div>
            </div>
          </div>

          <!-- Deltas + output -->
          <div v-if="result" class="grid grid-cols-1 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-4">
            <div class="min-w-0 space-y-1.5">
              <div class="flex items-center justify-between">
                <span class="text-xs font-medium text-muted-foreground">Deltas (mm) — back at top, front at bottom</span>
                <Button v-if="edited" variant="ghost" size="sm" class="h-6 px-2 text-xs" @click="deltas = result.deltas.map((r) => r.slice())">
                  Reset
                </Button>
              </div>
              <div class="overflow-x-auto">
                <div
                  class="grid gap-px min-w-[640px]"
                  :style="{ gridTemplateColumns: `1.5rem repeat(${deltas[0]?.length ?? 0}, minmax(0, 1fr))` }"
                >
                  <template v-for="r in rowsTopDown" :key="r">
                    <span class="text-[10px] text-muted-foreground self-center text-right pr-1 tabular-nums">{{ r }}</span>
                    <input
                      v-for="(d, c) in deltas[r]"
                      :key="c"
                      type="number"
                      step="0.005"
                      :value="d"
                      :title="cellTitle(r, c)"
                      :aria-label="`Delta row ${r} column ${c}`"
                      class="h-6 w-full min-w-0 rounded-sm border px-0.5 text-center text-[10px] tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                      :class="[cellClass(r, c), d === 0 ? 'text-muted-foreground' : 'font-medium']"
                      @change="setDelta(r, c, ($event.target as HTMLInputElement).value)"
                    />
                  </template>
                </div>
              </div>
            </div>
            <div class="min-w-0 space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-medium text-muted-foreground">
                  Corrected mesh <Badge v-if="edited" variant="secondary" class="text-[10px] ml-1">edited</Badge>
                </span>
                <div class="flex gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    class="h-7 gap-1.5 text-xs transition-all duration-200"
                    :class="copied ? 'bg-green-500/10 text-green-500 border-green-500/50' : ''"
                    @click="copyMesh"
                  >
                    <component :is="copied ? Check : Copy" class="h-3.5 w-3.5" />
                    {{ copied ? "Copied!" : "Copy" }}
                  </Button>
                  <Button variant="outline" size="sm" class="h-7 gap-1.5 text-xs" @click="downloadMesh">
                    <Download class="h-3.5 w-3.5" /> .cfg
                  </Button>
                  <Button size="sm" class="h-7 text-xs" @click="emit('load', correctedMesh)">Open in editor</Button>
                </div>
              </div>
              <Textarea :model-value="correctedMesh" readonly class="min-h-48 max-h-96 font-mono text-[11px]" data-testid="photo-corrected-mesh" />
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  </Teleport>
</template>
