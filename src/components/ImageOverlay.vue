<script setup lang="ts">
import { ref, computed } from "vue";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Maximize2, Move, Crosshair, RefreshCw, Upload } from "lucide-vue-next";
import type { BedMesh } from "@/types/mesh";
import { getPerspectiveMatrix } from "@/utils/perspective";

const props = defineProps<{
  mesh: BedMesh | null;
}>();

const imageUrl = ref<string | null>(null);
const isCalibrating = ref(false);
const isCalibrated = ref(false);
// Calibration points are normalized [0, 1] relative to the CONTAINER
const calibrationPoints = ref<{ x: number; y: number }[]>([]);
const containerRef = ref<HTMLDivElement | null>(null);

// Pan and Zoom state for the background image
const transform = ref({
  x: 0,
  y: 0,
  scale: 1,
});

const isDragging = ref(false);
const dragStart = ref({ x: 0, y: 0 });
const fileInputRef = ref<HTMLInputElement | null>(null);
const isOver = ref(false);

const processFile = (file: File) => {
  if (!file.type.startsWith("image/")) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    imageUrl.value = e.target?.result as string;
    // Reset state for new image
    transform.value = { x: 0, y: 0, scale: 1 };
    calibrationPoints.value = [];
  };
  reader.readAsDataURL(file);
};

const handleImageUpload = (event: Event) => {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (file) {
    processFile(file);
  }
};

const handleDrop = (e: DragEvent) => {
  e.preventDefault();
  isOver.value = false;
  const file = e.dataTransfer?.files[0];
  if (file) {
    processFile(file);
  }
};

const handleDragOver = (e: DragEvent) => {
  e.preventDefault();
  if (!imageUrl.value) {
    isOver.value = true;
  }
};

const handleDragLeave = () => {
  isOver.value = false;
};

const toggleCalibration = () => {
  if (isCalibrating.value) {
    // Applying calibration
    isCalibrated.value = true;
    isCalibrating.value = false;
  } else {
    // Entering calibration mode
    isCalibrating.value = true;
    // We don't reset isCalibrated here so the user can see the warped state
    // BUT the backgroundStyle should show the UNWARPED image during calibration
    if (calibrationPoints.value.length === 0) {
      // Initialize points toward the center so they are easy to grab
      calibrationPoints.value = [
        { x: 0.2, y: 0.2 }, // TL
        { x: 0.8, y: 0.2 }, // TR
        { x: 0.8, y: 0.8 }, // BR
        { x: 0.2, y: 0.8 }, // BL
      ];
    }
  }
};

const resetCalibration = () => {
  calibrationPoints.value = [];
  transform.value = { x: 0, y: 0, scale: 1 };
  isCalibrating.value = false;
  isCalibrated.value = false;
};

const onMouseDown = (e: MouseEvent) => {
  if (activePointIndex.value !== null || isCalibrated.value) return;
  isDragging.value = true;
  dragStart.value = {
    x: e.clientX - transform.value.x,
    y: e.clientY - transform.value.y,
  };
};

const onMouseMove = (e: MouseEvent) => {
  if (!isDragging.value || isCalibrated.value) return;
  transform.value.x = e.clientX - dragStart.value.x;
  transform.value.y = e.clientY - dragStart.value.y;
};

const onMouseUp = () => {
  isDragging.value = false;
};

const onWheel = (e: WheelEvent) => {
  if (isCalibrated.value) return;
  e.preventDefault();
  const delta = -e.deltaY;
  const factor = 1.1;
  const zoom = delta > 0 ? factor : 1 / factor;

  const newScale = Math.max(0.1, transform.value.scale * zoom);

  // Center zoom on mouse position
  if (containerRef.value) {
    const rect = containerRef.value.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    const dx = (mouseX - transform.value.x) / transform.value.scale;
    const dy = (mouseY - transform.value.y) / transform.value.scale;

    transform.value.scale = newScale;
    transform.value.x = mouseX - dx * newScale;
    transform.value.y = mouseY - dy * newScale;
  }
};

// Calibration point dragging
const activePointIndex = ref<number | null>(null);
const startDragPoint = (index: number, e: MouseEvent) => {
  e.stopPropagation();
  activePointIndex.value = index;
  window.addEventListener("mousemove", dragPoint);
  window.addEventListener("mouseup", stopDragPoint);
};

const dragPoint = (e: MouseEvent) => {
  if (activePointIndex.value === null || !containerRef.value) return;
  const rect = containerRef.value.getBoundingClientRect();

  // Normalized position in CONTAINER space [0, 1]
  let nx = (e.clientX - rect.left) / rect.width;
  let ny = (e.clientY - rect.top) / rect.height;

  // Clamp to [0, 1]
  nx = Math.max(0, Math.min(1, nx));
  ny = Math.max(0, Math.min(1, ny));

  calibrationPoints.value[activePointIndex.value] = { x: nx, y: ny };
};

const stopDragPoint = () => {
  activePointIndex.value = null;
  window.removeEventListener("mousemove", dragPoint);
  window.removeEventListener("mouseup", stopDragPoint);
};

// Compute the perspective transform style for the background image
const panZoomStyle = computed(() => {
  if (!imageUrl.value) return {};
  return {
    transform: `translate(${transform.value.x}px, ${transform.value.y}px) scale(${transform.value.scale})`,
    transformOrigin: "0 0",
    width: "100%",
    height: "100%",
  };
});

const perspectiveStyle = computed(() => {
  if (!imageUrl.value) return { width: "100%", height: "100%" };

  // Only apply perspective warp when calibrated AND not currently adjusting
  const showWarp = isCalibrated.value && !isCalibrating.value;

  if (calibrationPoints.value.length < 4 || !showWarp) {
    return {
      width: "100%",
      height: "100%",
      position: "absolute" as any,
      top: 0,
      left: 0,
    };
  }

  try {
    const rect = containerRef.value?.getBoundingClientRect();
    if (!rect) return { width: "100%", height: "100%" };

    const src = calibrationPoints.value.map((p) => ({
      x: p.x * rect.width,
      y: p.y * rect.height,
    }));

    const dst = [
      { x: 0, y: 0 },
      { x: rect.width, y: 0 },
      { x: rect.width, y: rect.height },
      { x: 0, y: rect.height },
    ];

    const matrix = getPerspectiveMatrix(src, dst);
    return {
      transform: matrix,
      transformOrigin: "0 0",
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      position: "absolute" as any,
      top: 0,
      left: 0,
    };
  } catch (e) {
    console.error("Perspective Matrix Error", e);
    return { width: "100%", height: "100%" };
  }
});

// Mesh points mapping to square container
const meshPoints = computed(() => {
  if (!props.mesh) return [];
  const { points, xCount, yCount } = props.mesh;

  const flatPoints: { x: number; y: number; z: number; color: string }[] = [];
  const zValues = points.flat();
  const minZ = Math.min(...zValues);
  const maxZ = Math.max(...zValues);
  const range = maxZ - minZ || 0.1;

  points.forEach((row, rowIndex) => {
    row.forEach((zValue, colIndex) => {
      // Position is normalized [0, 1]
      // x: 0 is left, 1 is right
      // y: 0 is top, 1 is bottom.
      // rowIndex 0 is bottom (minY), so y = (1 - rowIndex/...)
      const px = colIndex / (xCount - 1);
      const py = 1 - rowIndex / (yCount - 1);

      const normalizedZ = (zValue - minZ) / range;
      const color = `hsl(${240 * (1 - normalizedZ)}, 70%, 50%)`;

      flatPoints.push({
        x: px * 100,
        y: py * 100,
        z: zValue,
        color,
      });
    });
  });

  return flatPoints;
});
</script>

<template>
  <Card
    class="bg-zinc-900 border-zinc-800 text-zinc-100 overflow-hidden h-full flex flex-col"
  >
    <CardHeader
      class="flex flex-row items-center justify-between py-4 shrink-0"
    >
      <div class="space-y-1">
        <CardTitle class="text-lg font-medium">Image Overlay</CardTitle>
        <p class="text-xs text-zinc-500">Align photo with bed mesh grid</p>
      </div>
      <div class="flex gap-2">
        <Button
          v-if="imageUrl"
          variant="outline"
          size="sm"
          class="h-8 text-xs border-zinc-700 bg-zinc-800 hover:bg-zinc-700"
          :class="{
            'bg-blue-600 border-blue-500 text-white hover:bg-blue-500':
              isCalibrating,
          }"
          @click="toggleCalibration"
        >
          <Crosshair class="w-3.5 h-3.5 mr-1" />
          {{ isCalibrating ? "Apply" : "Calibrate" }}
        </Button>
        <Button
          v-if="imageUrl"
          variant="outline"
          size="sm"
          class="h-8 text-xs border-zinc-700 bg-zinc-800 hover:bg-zinc-700"
          @click="resetCalibration"
        >
          <RefreshCw class="w-3.5 h-3.5 mr-1" />
          Reset
        </Button>
        <Button
          v-if="!imageUrl"
          variant="outline"
          size="sm"
          class="h-8 text-xs border-zinc-700 bg-zinc-800 hover:bg-zinc-700"
          @click="fileInputRef?.click()"
        >
          <Upload class="w-3.5 h-3.5 mr-1" />
          Upload Image
        </Button>
        <input
          ref="fileInputRef"
          type="file"
          class="hidden"
          accept="image/*"
          @change="handleImageUpload"
        />
      </div>
    </CardHeader>

    <CardContent class="p-0 flex-1 relative min-h-0">
      <div
        ref="containerRef"
        class="absolute inset-0 bg-zinc-950 overflow-hidden select-none"
        :class="[
          isCalibrating ? 'cursor-crosshair' : 'cursor-move',
          isOver ? 'bg-zinc-800 ring-2 ring-blue-500 ring-inset' : '',
        ]"
        @mousedown="onMouseDown"
        @mousemove="onMouseMove"
        @mouseup="onMouseUp"
        @mouseleave="onMouseUp"
        @wheel="onWheel"
        @dragover="handleDragOver"
        @dragleave="handleDragLeave"
        @drop="handleDrop"
      >
        <!-- Background Image Layers -->
        <div
          v-if="imageUrl"
          class="pointer-events-none absolute inset-0"
          :style="perspectiveStyle"
        >
          <div class="w-full h-full" :style="panZoomStyle">
            <img
              :src="imageUrl"
              class="w-full h-full object-cover opacity-60"
              draggable="false"
            />
          </div>
        </div>

        <div
          v-if="!imageUrl"
          class="absolute inset-0 flex flex-col items-center justify-center text-zinc-600"
        >
          <Maximize2 class="w-12 h-12 mb-2 opacity-20" />
          <p class="text-sm">Upload a bed photo to start</p>
        </div>

        <!-- Static Mesh Overlay (Fixed Grid) -->
        <div
          v-if="props.mesh"
          class="absolute inset-0 pointer-events-none z-10"
        >
          <!-- Grid Lines -->
          <svg class="w-full h-full opacity-20">
            <line
              v-for="i in props.mesh.xCount"
              :key="'x-' + i"
              :x1="((i - 1) / (props.mesh.xCount - 1)) * 100 + '%'"
              y1="0"
              :x2="((i - 1) / (props.mesh.xCount - 1)) * 100 + '%'"
              y2="100%"
              stroke="white"
              stroke-width="1"
            />
            <line
              v-for="i in props.mesh.yCount"
              :key="'y-' + i"
              x1="0"
              :y1="((i - 1) / (props.mesh.yCount - 1)) * 100 + '%'"
              x2="100%"
              :y2="((i - 1) / (props.mesh.yCount - 1)) * 100 + '%'"
              stroke="white"
              stroke-width="1"
            />
          </svg>

          <!-- Mesh Points -->
          <div
            v-for="(point, index) in meshPoints"
            :key="index"
            class="absolute w-1.5 h-1.5 -ml-0.75 -mt-0.75 rounded-full border border-white/30"
            :style="{
              left: point.x + '%',
              top: point.y + '%',
              backgroundColor: point.color,
            }"
          />
        </div>

        <!-- Calibration Markers -->
        <template v-if="isCalibrating">
          <div
            v-for="(point, index) in calibrationPoints"
            :key="index"
            class="absolute w-8 h-8 -ml-4 -mt-4 flex items-center justify-center cursor-move z-10"
            :style="{
              left: point.x * 100 + '%',
              top: point.y * 100 + '%',
            }"
            @mousedown="startDragPoint(index, $event)"
          >
            <div
              class="absolute inset-0 border-2 border-dashed border-blue-500/50 rounded-full animate-pulse"
            />
            <div
              class="w-2 h-2 bg-blue-500 rounded-full shadow-[0_0_10px_rgba(59,130,246,0.8)]"
            />
            <span
              class="absolute -top-6 text-[10px] font-bold text-blue-400 bg-black/80 px-1.5 py-0.5 rounded border border-blue-500/30 whitespace-nowrap"
            >
              {{
                ["Top Left", "Top Right", "Bottom Right", "Bottom Left"][index]
              }}
            </span>
          </div>
        </template>

        <!-- Instruction Badge -->
        <div class="absolute bottom-4 left-4 flex gap-2 pointer-events-none">
          <Badge
            variant="outline"
            class="bg-black/60 text-zinc-300 border-zinc-700 text-[10px] py-0.5 px-2"
          >
            <Move v-if="!isCalibrating" class="w-3 h-3 mr-1.5" />
            <Crosshair v-else class="w-3 h-3 mr-1.5" />
            {{
              isCalibrating
                ? "Place markers on corners of the bed"
                : "Pan & Zoom to position bed"
            }}
          </Badge>
        </div>
      </div>
    </CardContent>
  </Card>
</template>

<style scoped>
.animate-pulse {
  animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.5;
    transform: scale(1.1);
  }
}
</style>
