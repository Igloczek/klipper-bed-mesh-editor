<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { BedMesh } from "@/types/mesh";
import {
  BED_PRESETS,
  DEFAULT_LAYER_HEIGHT,
  DEFAULT_MARGIN,
  LAYER_HEIGHT_PRESETS,
  downloadStlFile,
  formatDimension,
  formatStlFilename,
  generateTestSheetStl,
  getMeshBoundsDimensions,
  validateTestSheetConfig,
  type BedPreset,
} from "@/utils/stlGenerator";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Box, Check, Download, Ruler, X } from "lucide-vue-next";

const props = defineProps<{
  open: boolean;
  mesh: BedMesh | null;
}>();

const emit = defineEmits<{
  close: [];
}>();

const widthInput = ref<number | string>(220);
const depthInput = ref<number | string>(220);
const marginInput = ref<number | string>(DEFAULT_MARGIN);
const heightInput = ref<number | string>(DEFAULT_LAYER_HEIGHT);
const downloaded = ref(false);
const downloadError = ref<string | null>(null);
let downloadedTimer: ReturnType<typeof setTimeout> | null = null;

function toNumeric(value: number | string): number {
  if (typeof value === "number") return value;
  if (value.trim() === "") return NaN;
  return Number(value);
}

const meshBounds = computed(() => getMeshBoundsDimensions(props.mesh));

const validation = computed(() =>
  validateTestSheetConfig({
    width: toNumeric(widthInput.value),
    depth: toNumeric(depthInput.value),
    margin: toNumeric(marginInput.value),
    height: toNumeric(heightInput.value),
  }),
);

const previewFilename = computed(() =>
  validation.value.valid ? formatStlFilename(validation.value.dimensions) : "",
);

const matchesMeshBounds = computed(() => {
  if (!meshBounds.value) return false;
  return (
    toNumeric(widthInput.value) === meshBounds.value.width &&
    toNumeric(depthInput.value) === meshBounds.value.depth &&
    toNumeric(marginInput.value) === 0
  );
});

function isPresetActive(preset: BedPreset): boolean {
  return (
    toNumeric(widthInput.value) === preset.width &&
    toNumeric(depthInput.value) === preset.depth
  );
}

function applyPreset(preset: BedPreset) {
  widthInput.value = preset.width;
  depthInput.value = preset.depth;
  downloadError.value = null;
}

function applyMeshBounds() {
  if (!meshBounds.value) return;
  widthInput.value = meshBounds.value.width;
  depthInput.value = meshBounds.value.depth;
  marginInput.value = 0;
  downloadError.value = null;
}

function handleDownload() {
  downloadError.value = null;
  if (!validation.value.valid) return;

  try {
    const result = generateTestSheetStl({
      width: toNumeric(widthInput.value),
      depth: toNumeric(depthInput.value),
      margin: toNumeric(marginInput.value),
      height: toNumeric(heightInput.value),
    });
    downloadStlFile(result.data, result.filename);

    downloaded.value = true;
    if (downloadedTimer) clearTimeout(downloadedTimer);
    downloadedTimer = setTimeout(() => {
      downloaded.value = false;
    }, 2000);
  } catch (err) {
    downloadError.value =
      err instanceof Error ? err.message : "Failed to generate STL file.";
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && props.open) {
    emit("close");
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      downloadError.value = null;
      window.addEventListener("keydown", handleKeydown);
    } else {
      window.removeEventListener("keydown", handleKeydown);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  window.removeEventListener("keydown", handleKeydown);
  if (downloadedTimer) clearTimeout(downloadedTimer);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="stl-generator-title"
      @click.self="emit('close')"
    >
      <Card
        class="w-full max-w-xl shadow-2xl border-border bg-card text-card-foreground my-auto"
      >
        <CardHeader class="pb-3">
          <div class="flex items-start justify-between gap-3">
            <div class="space-y-1">
              <CardTitle
                id="stl-generator-title"
                class="text-lg flex items-center gap-2"
              >
                <Box class="h-4 w-4 text-primary" />
                <span>Bed-Level Test Sheet STL</span>
              </CardTitle>
              <CardDescription class="text-xs">
                Generate a flat, solid single-layer STL sheet (Z = 0 to layer
                height) to print and photograph for overlay calibration.
              </CardDescription>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close STL generator"
              @click="emit('close')"
              class="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X class="h-4 w-4" />
            </Button>
          </div>
        </CardHeader>

        <CardContent class="space-y-4">
          <!-- Parsed mesh bounds quick-fill -->
          <div
            v-if="meshBounds"
            class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
          >
            <div class="flex items-center gap-2 text-xs">
              <Ruler class="h-3.5 w-3.5 text-primary shrink-0" />
              <span class="text-muted-foreground">
                Parsed mesh bounds:
                <span class="font-medium text-foreground">
                  {{ meshBounds.width }} × {{ meshBounds.depth }} mm
                </span>
              </span>
            </div>
            <Button
              :variant="matchesMeshBounds ? 'secondary' : 'outline'"
              size="sm"
              class="h-7 text-xs px-2.5"
              @click="applyMeshBounds"
            >
              Use Mesh Bounds
            </Button>
          </div>

          <!-- Printer bed presets -->
          <div class="space-y-1.5">
            <span class="text-xs font-medium text-foreground">
              Printer Bed Presets
            </span>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              <button
                v-for="preset in BED_PRESETS"
                :key="preset.id"
                type="button"
                @click="applyPreset(preset)"
                class="rounded-md border px-2.5 py-1.5 text-left transition-colors cursor-pointer"
                :class="
                  isPresetActive(preset)
                    ? 'border-primary bg-primary/10 text-foreground'
                    : 'border-border bg-background/60 hover:bg-accent text-muted-foreground hover:text-foreground'
                "
              >
                <div class="text-[11px] font-medium leading-tight truncate">
                  {{ preset.name }}
                </div>
                <div class="text-[10px] font-mono opacity-80 mt-0.5">
                  {{ preset.width }}×{{ preset.depth }} mm
                </div>
              </button>
            </div>
          </div>

          <!-- Custom dimensions & margin -->
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label class="space-y-1 block">
              <span class="text-xs font-medium text-foreground block">
                Width X (mm)
              </span>
              <input
                v-model.number="widthInput"
                type="number"
                step="any"
                min="1"
                data-testid="stl-width-input"
                class="w-full h-9 rounded-md border border-input bg-background px-3 py-1 text-sm font-mono text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
              />
            </label>

            <label class="space-y-1 block">
              <span class="text-xs font-medium text-foreground block">
                Depth Y (mm)
              </span>
              <input
                v-model.number="depthInput"
                type="number"
                step="any"
                min="1"
                data-testid="stl-depth-input"
                class="w-full h-9 rounded-md border border-input bg-background px-3 py-1 text-sm font-mono text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
              />
            </label>

            <div class="space-y-1">
              <label class="block">
                <span class="text-xs font-medium text-foreground block">
                  Edge Margin (mm)
                </span>
                <input
                  v-model.number="marginInput"
                  type="number"
                  step="any"
                  min="0"
                  data-testid="stl-margin-input"
                  class="mt-1 w-full h-9 rounded-md border border-input bg-background px-3 py-1 text-sm font-mono text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
                />
              </label>
              <div class="flex items-center gap-1">
                <button
                  v-for="m in [0, 2, 5]"
                  :key="m"
                  type="button"
                  @click="marginInput = m"
                  class="rounded border px-1.5 py-0.5 text-[10px] font-mono transition-colors cursor-pointer"
                  :class="
                    toNumeric(marginInput) === m
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border text-muted-foreground hover:text-foreground'
                  "
                >
                  {{ m }} mm
                </button>
              </div>
            </div>
          </div>

          <!-- Layer height / thickness -->
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-foreground">
                Layer Height / Thickness (mm)
              </span>
              <span class="text-[11px] text-muted-foreground">
                Match your first-layer height
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <div class="flex items-center gap-1.5">
                <Button
                  v-for="lh in LAYER_HEIGHT_PRESETS"
                  :key="lh"
                  type="button"
                  size="sm"
                  :variant="
                    toNumeric(heightInput) === lh ? 'default' : 'outline'
                  "
                  class="h-8 px-2.5 font-mono text-xs"
                  @click="heightInput = lh"
                >
                  {{ lh.toFixed(2) }}
                </Button>
              </div>
              <input
                v-model.number="heightInput"
                type="number"
                step="0.01"
                min="0.01"
                aria-label="Custom layer height in mm"
                data-testid="stl-height-input"
                class="w-24 h-8 rounded-md border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
              />
            </div>
          </div>

          <!-- Output summary or validation error -->
          <div
            v-if="validation.valid && !downloadError"
            class="rounded-md border border-border bg-muted/40 px-3 py-2.5 space-y-1"
            data-testid="stl-summary"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs text-muted-foreground">
                Effective sheet size
              </span>
              <Badge variant="outline" class="font-mono text-xs">
                {{ formatDimension(validation.dimensions.width) }} ×
                {{ formatDimension(validation.dimensions.depth) }} ×
                {{ formatDimension(validation.dimensions.height, 2) }} mm
              </Badge>
            </div>
            <div
              class="text-[11px] font-mono text-muted-foreground truncate"
              :title="previewFilename"
            >
              File: {{ previewFilename }}
            </div>
          </div>

          <div
            v-else
            role="alert"
            data-testid="stl-error"
            class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {{ downloadError || (!validation.valid ? validation.error : "") }}
          </div>
        </CardContent>

        <CardFooter class="flex items-center justify-end gap-2 pt-1">
          <Button variant="ghost" size="sm" @click="emit('close')">
            Close
          </Button>
          <Button
            size="sm"
            :disabled="!validation.valid"
            @click="handleDownload"
            data-testid="stl-download-btn"
            class="gap-1.5 transition-all duration-200"
            :class="
              downloaded
                ? 'bg-green-600 text-white hover:bg-green-600/90'
                : ''
            "
          >
            <component :is="downloaded ? Check : Download" class="h-3.5 w-3.5" />
            <span>{{ downloaded ? "Downloaded!" : "Download STL" }}</span>
          </Button>
        </CardFooter>
      </Card>
    </div>
  </Teleport>
</template>
