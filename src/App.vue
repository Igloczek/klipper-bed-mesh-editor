<script setup lang="ts">
import { ref, computed } from "vue";
import type { BedMesh } from "@/types/mesh";
import { parseMesh, serializeMesh } from "@/utils/meshParser";
import MeshInput from "@/components/MeshInput.vue";
import MeshGrid from "@/components/MeshGrid.vue";
import ImageOverlay from "@/components/ImageOverlay.vue";
import StlGeneratorModal from "@/components/StlGeneratorModal.vue";
import BacklightMode from "@/components/BacklightMode.vue";
import PhotoCorrection from "@/components/PhotoCorrection.vue";
import LadderTest from "@/components/LadderTest.vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

import {
  Grid3x3,
  ChevronRight,
  Copy,
  Check,
  Box,
  Lightbulb,
  Camera,
} from "lucide-vue-next";

const inputText = ref(`#*# [bed_mesh default]
#*# version = 1
#*# points =
#*# 	-0.725000, -0.675000, -0.605000, -0.475000, -0.475000, -0.425000
#*# 	-0.575000, -0.512500, -0.475000, -0.340000, -0.312500, -0.295000
#*# 	-0.437500, -0.362500, -0.292500, -0.190000, -0.212500, -0.225000
#*# 	-0.325000, -0.310000, -0.225000, -0.112500, -0.157500, -0.200000
#*# 	-0.325000, -0.307500, -0.225000, -0.157500, -0.187500, -0.215000
#*# 	-0.400000, -0.340000, -0.277500, -0.187500, -0.195000, -0.275000
#*# x_count = 6
#*# y_count = 6
#*# mesh_x_pps = 6
#*# mesh_y_pps = 6
#*# algo = bicubic
#*# tension = 0.2
#*# min_x = 5.0
#*# max_x = 240.0
#*# min_y = 5.0
#*# max_y = 240.0`);

const mesh = ref<BedMesh | null>(null);
const initialMesh = ref<BedMesh | null>(null);
const parseError = ref<string | null>(null);
const showOutput = ref(false);
const showStlGenerator = ref(false);
const showBacklight = ref(false);
const showPhotoCorrection = ref(false);
const showLadder = ref(false);

function openLadder() {
  showPhotoCorrection.value = false;
  showLadder.value = true;
}

function loadCorrectedMesh(text: string) {
  inputText.value = text;
  showPhotoCorrection.value = false;
  showLadder.value = false;
  handleParse();
}

function handleParse() {
  parseError.value = null;
  const result = parseMesh(inputText.value);
  if (result) {
    mesh.value = result;
    // Deep copy for initial state
    initialMesh.value = JSON.parse(JSON.stringify(result));
    showOutput.value = false;
  } else {
    parseError.value = "Failed to parse bed mesh. Please check the format.";
  }
}

function updatePoint(row: number, col: number, value: number) {
  if (!mesh.value) return;
  mesh.value.points[row][col] = value;
}

const outputText = computed(() => {
  if (!mesh.value) return "";
  return serializeMesh(mesh.value);
});

const copied = ref(false);

function copyOutput() {
  navigator.clipboard.writeText(outputText.value);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 2000);
}

// Theme initialization
const initTheme = () => {
  const isDark =
    localStorage.theme === "dark" ||
    (!("theme" in localStorage) &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);

  if (isDark) {
    document.documentElement.classList.add("dark");
  } else {
    document.documentElement.classList.remove("dark");
  }
};

// Handle system theme changes
const mq = window.matchMedia("(prefers-color-scheme: dark)");
const handleThemeChange = () => {
  if (!("theme" in localStorage)) {
    initTheme();
  }
};

mq.addEventListener("change", handleThemeChange);

initTheme();
</script>

<template>
  <div
    class="h-screen w-screen bg-background text-foreground flex flex-col overflow-hidden"
  >
    <!-- Header (status bar style) -->
    <header
      class="shrink-0 flex items-center justify-between px-3 h-10 border-b border-border/60 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60"
    >
      <div class="flex items-center gap-2">
        <div
          class="h-6 w-6 rounded-md bg-primary/10 flex items-center justify-center"
        >
          <Grid3x3 class="h-3.5 w-3.5 text-primary" />
        </div>
        <span
          class="text-sm font-medium tracking-tight text-foreground"
          :class="mesh ? 'hidden sm:inline' : ''"
        >
          Klipper Bed Mesh Editor
        </span>
        <ChevronRight class="h-3.5 w-3.5 text-muted-foreground/50" />
        <span
          class="text-xs text-muted-foreground font-normal hidden sm:inline"
        >
          Edit your bed mesh points visually
        </span>
      </div>
      <div class="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          @click="showPhotoCorrection = true"
          data-testid="open-photo-correction"
          aria-label="Correct from photo"
          title="Analyse a photo of the test print and correct the mesh"
          class="font-medium text-xs h-7 px-2.5 gap-1.5"
        >
          <Camera class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">Photo fix</span>
        </Button>
        <Button
          variant="outline"
          size="sm"
          @click="showBacklight = true"
          data-testid="open-backlight"
          aria-label="Backlight mode"
          title="Full-screen solid color to photograph a test print against the screen"
          class="font-medium text-xs h-7 px-2.5 gap-1.5"
        >
          <Lightbulb class="h-3.5 w-3.5" />
          <!-- Icon-only on phones once the parsed-mesh buttons crowd the header -->
          <span :class="mesh ? 'hidden sm:inline' : ''">Backlight</span>
        </Button>
        <Button
          variant="outline"
          size="sm"
          @click="showStlGenerator = true"
          data-testid="open-stl-generator-header"
          aria-label="Test Sheet STL"
          class="font-medium text-xs h-7 px-2.5 gap-1.5"
        >
          <Box class="h-3.5 w-3.5" />
          <span :class="mesh ? 'hidden sm:inline' : ''">Test Sheet STL</span>
        </Button>
        <template v-if="mesh">
          <div class="h-4 w-px bg-border mx-0.5"></div>
          <Button
            variant="ghost"
            size="sm"
            @click="mesh = null"
            class="font-medium text-xs h-7 px-2 text-muted-foreground hover:text-foreground"
          >
            Back
          </Button>
          <div class="h-4 w-px bg-border mx-0.5"></div>
          <Button
            variant="ghost"
            size="sm"
            @click="showOutput = !showOutput"
            class="font-medium text-xs h-7 px-2"
          >
            {{ showOutput ? "Hide Output" : "Show Output" }}
          </Button>
        </template>
      </div>
    </header>

    <!-- Main content -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3 flex-1 min-h-0 p-3">
      <!-- Left column -->
      <div class="flex flex-col gap-4 overflow-auto">
        <!-- Input section (collapsed when mesh is parsed) -->
        <div v-if="!mesh" class="flex flex-col gap-3">
          <MeshInput v-model="inputText" @parse="handleParse" />
          <p v-if="parseError" class="text-red-400 text-sm">
            {{ parseError }}
          </p>

          <Card class="border-border/80">
            <CardHeader class="pb-2">
              <div class="flex items-center justify-between gap-2">
                <CardTitle class="text-base flex items-center gap-2">
                  <Camera class="h-4 w-4 text-primary" />
                  <span>Correct From a Photo</span>
                </CardTitle>
                <Badge variant="secondary" class="text-[10px]">
                  Local app
                </Badge>
              </div>
              <CardDescription class="text-xs">
                Photograph the printed test sheet (backlit or on the bed) and get
                a corrected mesh with per-point deltas.
              </CardDescription>
            </CardHeader>
            <CardContent class="pt-0">
              <Button
                variant="outline"
                size="sm"
                @click="showPhotoCorrection = true"
                data-testid="open-photo-correction-card"
                class="w-full gap-1.5"
              >
                <Camera class="h-3.5 w-3.5" />
                <span>Analyse a Test Print Photo</span>
              </Button>
            </CardContent>
          </Card>

          <Card class="border-border/80">
            <CardHeader class="pb-2">
              <div class="flex items-center justify-between gap-2">
                <CardTitle class="text-base flex items-center gap-2">
                  <Box class="h-4 w-4 text-primary" />
                  <span>Bed-Level Test Sheet STL</span>
                </CardTitle>
                <Badge variant="secondary" class="text-[10px]">
                  No CAD needed
                </Badge>
              </div>
              <CardDescription class="text-xs">
                Need a single-layer print to photograph for overlay calibration?
                Generate a flat test sheet STL for any bed size.
              </CardDescription>
            </CardHeader>
            <CardContent class="pt-0">
              <Button
                variant="outline"
                size="sm"
                @click="showStlGenerator = true"
                data-testid="open-stl-generator-card"
                class="w-full gap-1.5"
              >
                <Box class="h-3.5 w-3.5" />
                <span>Generate Test Sheet STL</span>
              </Button>
            </CardContent>
          </Card>
        </div>

        <!-- Mesh Grid -->
        <template v-if="mesh">
          <MeshGrid :mesh="mesh" @update:point="updatePoint" />

          <!-- Output section -->
          <Card v-if="showOutput" class="shrink-0">
            <CardHeader class="pb-3">
              <CardTitle class="text-lg flex items-center justify-between">
                <span>Output</span>
                <Button
                  variant="outline"
                  size="sm"
                  @click="copyOutput"
                  class="gap-1.5 transition-all duration-200"
                  :class="
                    copied
                      ? 'bg-green-500/10 text-green-500 border-green-500/50'
                      : ''
                  "
                >
                  <component :is="copied ? Check : Copy" class="h-3.5 w-3.5" />
                  <span>{{ copied ? "Copied!" : "Copy to Clipboard" }}</span>
                </Button>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Textarea
                :model-value="outputText"
                readonly
                class="min-h-50 font-mono text-xs"
              />
            </CardContent>
          </Card>
        </template>
      </div>

      <!-- Right column: Image overlay -->
      <ImageOverlay
        :mesh="mesh"
        :initial-mesh="initialMesh"
        @update:point="updatePoint"
      />
    </div>

    <StlGeneratorModal
      :open="showStlGenerator"
      :mesh="mesh"
      @close="showStlGenerator = false"
    />

    <BacklightMode v-if="showBacklight" @close="showBacklight = false" />

    <PhotoCorrection
      v-if="showPhotoCorrection"
      :initial-mesh="mesh ? outputText : inputText"
      @close="showPhotoCorrection = false"
      @load="loadCorrectedMesh"
      @ladder="openLadder"
    />

    <LadderTest
      v-if="showLadder"
      :initial-mesh="mesh ? outputText : inputText"
      @close="showLadder = false"
      @load="loadCorrectedMesh"
    />
  </div>
</template>
