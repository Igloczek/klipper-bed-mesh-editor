<script setup lang="ts">
import { ref, computed } from "vue";
import type { BedMesh } from "@/types/mesh";
import { parseMesh, serializeMesh } from "@/utils/meshParser";
import MeshInput from "@/components/MeshInput.vue";
import MeshGrid from "@/components/MeshGrid.vue";
import ImageOverlay from "@/components/ImageOverlay.vue";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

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
const parseError = ref<string | null>(null);
const showOutput = ref(false);

function handleParse() {
  parseError.value = null;
  const result = parseMesh(inputText.value);
  if (result) {
    mesh.value = result;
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

function copyOutput() {
  navigator.clipboard.writeText(outputText.value);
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
    class="h-screen w-screen bg-background text-foreground flex flex-col p-6 overflow-hidden"
  >
    <!-- Header -->
    <header class="mb-6 shrink-0">
      <h1
        class="text-2xl font-bold bg-linear-to-r from-blue-400 to-purple-500 bg-clip-text text-transparent"
      >
        Klipper Bed Mesh Editor
      </h1>
      <p class="text-muted-foreground text-sm font-medium">
        Edit your bed mesh points visually
      </p>
    </header>

    <!-- Main content -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6 flex-1 min-h-0">
      <!-- Left column -->
      <div class="flex flex-col gap-4 overflow-auto">
        <!-- Input section (collapsed when mesh is parsed) -->
        <div v-if="!mesh">
          <MeshInput v-model="inputText" @parse="handleParse" />
          <p v-if="parseError" class="mt-2 text-red-400 text-sm">
            {{ parseError }}
          </p>
        </div>

        <!-- Mesh Grid -->
        <template v-if="mesh">
          <div class="flex gap-2 mb-2 shrink-0">
            <Button
              variant="secondary"
              size="sm"
              @click="mesh = null"
              class="font-medium"
            >
              ← Back to Input
            </Button>
            <Button
              variant="outline"
              size="sm"
              @click="showOutput = !showOutput"
              class="font-medium"
            >
              {{ showOutput ? "Hide Output" : "Show Output" }}
            </Button>
          </div>

          <MeshGrid :mesh="mesh" @update:point="updatePoint" />

          <!-- Output section -->
          <Card v-if="showOutput" class="shrink-0">
            <CardHeader class="pb-3">
              <CardTitle class="text-lg flex items-center justify-between">
                <span>Output</span>
                <Button variant="outline" size="sm" @click="copyOutput">
                  Copy to Clipboard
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
      <ImageOverlay :mesh="mesh" />
    </div>
  </div>
</template>
