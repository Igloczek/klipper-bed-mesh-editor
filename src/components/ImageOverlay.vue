<script setup lang="ts">
import { ref, computed } from "vue";
import { useResizeObserver } from "@vueuse/core";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Maximize2, Move, Crosshair, RefreshCw, Upload } from "lucide-vue-next";
import type { BedMesh } from "@/types/mesh";
import { getPerspectiveMatrix } from "@/utils/perspective";
import PointEditor from "@/components/PointEditor.vue";

const props = defineProps<{
  mesh: BedMesh | null;
  initialMesh: BedMesh | null;
}>();

const emit = defineEmits<{
  "update:point": [row: number, col: number, value: number];
}>();

const imageUrl = ref<string | null>(null);
const isCalibrating = ref(false);
const isCalibrated = ref(false);
// Calibration points are normalized [0, 1] relative to the SOURCE IMAGE
const calibrationPoints = ref<{ u: number; v: number }[]>([]);
const imageDimensions = ref({ width: 0, height: 0 });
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

// Store the last container size to handle resizing
const lastContainerSize = ref({ width: 0, height: 0 });

// Helper to get the image content box with specific container dimensions
const getImageContentBoxWithSize = (
  containerWidth: number,
  containerHeight: number,
) => {
  if (!imageDimensions.value.width) return null;
  const iw = imageDimensions.value.width;
  const ih = imageDimensions.value.height;

  const scale = Math.min(containerWidth / iw, containerHeight / ih);
  const w = iw * scale;
  const h = ih * scale;
  const x = (containerWidth - w) / 2;
  const y = (containerHeight - h) / 2;

  return { x, y, width: w, height: h };
};

useResizeObserver(containerRef, (entries) => {
  const entry = entries[0];
  const { width: newWidth, height: newHeight } = entry.contentRect;

  // Reset calibration when container size changes (after initial load)
  if (
    lastContainerSize.value.width > 0 &&
    lastContainerSize.value.height > 0 &&
    (lastContainerSize.value.width !== newWidth ||
      lastContainerSize.value.height !== newHeight)
  ) {
    if (isCalibrated.value || isCalibrating.value) {
      // Reset calibration state on resize
      calibrationPoints.value = [];
      transform.value = { x: 0, y: 0, scale: 1 };
      isCalibrating.value = false;
      isCalibrated.value = false;
    }
  }

  lastContainerSize.value = { width: newWidth, height: newHeight };
});

const processFile = (file: File) => {
  if (!file.type.startsWith("image/")) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    const dataUrl = e.target?.result as string;
    imageUrl.value = dataUrl;

    // Store natural dimensions for anchoring logic
    const img = new Image();
    img.onload = () => {
      imageDimensions.value = {
        width: img.naturalWidth,
        height: img.naturalHeight,
      };

      transform.value = { x: 0, y: 0, scale: 1 };
      calibrationPoints.value = [];
      isCalibrated.value = false;
    };
    img.src = dataUrl;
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
    if (calibrationPoints.value.length === 0) {
      // Initialize points toward the center of the image
      calibrationPoints.value = [
        { u: 0.2, v: 0.2 }, // TL
        { u: 0.8, v: 0.2 }, // TR
        { u: 0.8, v: 0.8 }, // BR
        { u: 0.2, v: 0.8 }, // BL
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
const getImageContentBox = () => {
  if (!containerRef.value || !imageDimensions.value.width) return null;
  const rect = containerRef.value.getBoundingClientRect();
  return getImageContentBoxWithSize(rect.width, rect.height);
};

// Map normalized image point (u, v) to container pixel coordinates (x, y)
const imageToContainer = (u: number, v: number) => {
  const box = getImageContentBox();
  if (!box) return { x: 0, y: 0 };

  // 1. Position within the original "contained" image box
  const baseX = box.x + u * box.width;
  const baseY = box.y + v * box.height;

  // 2. Apply the pan/zoom transform
  return {
    x: transform.value.x + baseX * transform.value.scale,
    y: transform.value.y + baseY * transform.value.scale,
  };
};

// Map container pixel coordinates (x, y) back to normalized image space (u, v)
const containerToImage = (x: number, y: number) => {
  const box = getImageContentBox();
  if (!box) return { u: 0, v: 0 };

  // 1. Invert pan/zoom
  const baseX = (x - transform.value.x) / transform.value.scale;
  const baseY = (y - transform.value.y) / transform.value.scale;

  // 2. Invert "contained" positioning
  return {
    u: (baseX - box.x) / box.width,
    v: (baseY - box.y) / box.height,
  };
};

const dragPoint = (e: MouseEvent) => {
  if (activePointIndex.value === null || !containerRef.value) return;
  const rect = containerRef.value.getBoundingClientRect();

  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;

  const { u, v } = containerToImage(px, py);
  calibrationPoints.value[activePointIndex.value] = { u, v };
};

const stopDragPoint = () => {
  activePointIndex.value = null;
  window.removeEventListener("mousemove", dragPoint);
  window.removeEventListener("mouseup", stopDragPoint);
};

// --- Point Editing Logic ---

const selectedPoint = ref<{ row: number; col: number } | null>(null);
const popupPosition = ref({ top: 0, left: 0, placement: "bottom" });

function selectPoint(row: number, col: number, event: MouseEvent) {
  if (isCalibrating.value || !isCalibrated.value) return;

  event.stopPropagation();

  if (selectedPoint.value?.row === row && selectedPoint.value?.col === col) {
    selectedPoint.value = null;
  } else {
    selectedPoint.value = { row, col };

    // Calculate position
    const target = event.currentTarget as HTMLElement;
    const targetRect = target.getBoundingClientRect();

    // Viewport relative coordinates (for Teleport/Fixed placement)
    const centerLeft = targetRect.left + targetRect.width / 2;
    const isBottomHalf = targetRect.top > window.innerHeight / 2;

    // Clamp horizontal position to screen bounds
    const estimatedWidth = 350;
    const padding = 12;
    const minLeft = estimatedWidth / 2 + padding;
    const maxLeft = window.innerWidth - estimatedWidth / 2 - padding;

    const clampedLeft = Math.max(minLeft, Math.min(centerLeft, maxLeft));

    popupPosition.value = {
      top: isBottomHalf ? targetRect.top - 8 : targetRect.bottom + 8,
      left: clampedLeft,
      placement: isBottomHalf ? "top" : "bottom",
    };
  }
}

function updatePoint(delta: number) {
  if (!selectedPoint.value || !props.mesh) return;
  const { row, col } = selectedPoint.value;
  const newValue = props.mesh.points[row][col] + delta;
  emit("update:point", row, col, newValue);
}

function closeEditor() {
  selectedPoint.value = null;
}

// Points projected to container space for display and matrix calculation
const displayPoints = computed(() => {
  return calibrationPoints.value.map((p) => imageToContainer(p.u, p.v));
});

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

    const src = displayPoints.value;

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

  const flatPoints: {
    x: number;
    y: number;
    z: number;
    color: string;
    row: number;
    col: number;
    delta: number;
  }[] = [];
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

      // Calculate delta if initial mesh is present
      let delta = 0;
      if (
        props.initialMesh &&
        props.initialMesh.points[rowIndex] &&
        props.initialMesh.points[rowIndex][colIndex] !== undefined
      ) {
        delta = zValue - props.initialMesh.points[rowIndex][colIndex];
      }

      flatPoints.push({
        x: px * 100,
        y: py * 100,
        z: zValue,
        color,
        row: rowIndex,
        col: colIndex,
        delta,
      });
    });
  });

  return flatPoints;
});
</script>

<template>
  <Card
    class="flex-1 flex flex-col min-h-0 bg-card text-card-foreground border-border"
  >
    <CardHeader class="pb-3">
      <CardTitle class="text-lg flex items-center justify-between">
        <span>Image Overlay</span>
        <div class="flex gap-2">
          <Button
            v-if="imageUrl"
            :variant="isCalibrating ? 'default' : 'outline'"
            size="sm"
            class="h-7 text-[10px] px-2"
            @click="toggleCalibration"
          >
            <Crosshair class="w-3 h-3 mr-1" />
            {{ isCalibrating ? "Apply" : "Calibrate" }}
          </Button>
          <Button
            v-if="imageUrl"
            variant="outline"
            size="sm"
            class="h-7 text-[10px] px-2"
            @click="resetCalibration"
          >
            <RefreshCw class="w-3 h-3 mr-1" />
            Reset
          </Button>
          <Button
            v-if="!imageUrl"
            variant="outline"
            size="sm"
            class="h-7 text-[10px] px-2"
            @click="fileInputRef?.click()"
          >
            <Upload class="w-3 h-3 mr-1" />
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
      </CardTitle>
    </CardHeader>
    <div
      class="flex-1 min-h-0 flex flex-col items-center justify-center p-1 relative"
    >
      <div
        ref="containerRef"
        class="h-full w-auto max-w-full bg-background relative select-none flex items-center justify-center"
        :style="{
          aspectRatio:
            props.mesh && props.mesh.xCount && props.mesh.yCount
              ? `${props.mesh.xCount} / ${props.mesh.yCount}`
              : '1 / 1',
        }"
        :class="[
          isCalibrating ? 'cursor-crosshair' : 'cursor-move',
          isOver ? 'bg-accent/10 ring-2 ring-primary ring-inset' : '',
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
        <!-- Background Image Layers (Clipped) -->
        <div class="absolute inset-0 overflow-hidden pointer-events-none">
          <div
            v-if="imageUrl"
            class="absolute inset-0 flex items-center justify-center"
            :style="perspectiveStyle"
          >
            <div class="w-full h-full" :style="panZoomStyle">
              <img
                :src="imageUrl"
                class="w-full h-full object-contain opacity-80"
                draggable="false"
              />
            </div>
          </div>

          <div
            v-if="!imageUrl"
            class="absolute inset-0 flex flex-col items-center justify-center text-zinc-600"
          >
            <Maximize2 class="w-10 h-10 mb-2 opacity-10" />
            <p class="text-xs opacity-50">Upload a bed photo to start</p>
          </div>
        </div>

        <!-- Static Mesh Overlay (Fixed Grid) -->
        <div
          v-if="props.mesh && isCalibrated"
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
          <!-- Mesh Points -->
          <div
            v-for="(point, index) in meshPoints"
            :key="index"
            class="absolute flex items-center justify-center group"
            :class="[
              isCalibrated && !isCalibrating
                ? 'pointer-events-auto cursor-pointer'
                : 'pointer-events-none',
            ]"
            :style="{
              left: point.x + '%',
              top: point.y + '%',
              transform: 'translate(-50%, -50%)',
            }"
            @click="selectPoint(point.row, point.col, $event)"
          >
            <!-- Render Value if Delta exists, otherwise Render Dot -->
            <template v-if="Math.abs(point.delta) > 0.0001">
              <div
                class="flex items-center justify-center px-1 py-0.5 rounded text-[10px] font-bold text-white shadow-sm whitespace-nowrap transition-all duration-200"
                :class="[
                  point.delta > 0 ? 'bg-red-500' : 'bg-blue-500',
                  selectedPoint?.row === point.row &&
                  selectedPoint?.col === point.col
                    ? 'ring-2 ring-white scale-110 z-20'
                    : 'group-hover:scale-110 z-10',
                ]"
                style="min-width: 24px"
              >
                {{ point.delta > 0 ? "+" : "" }}{{ point.delta.toFixed(3) }}
              </div>
            </template>

            <!-- Original Dot Visual (only if no significant delta) -->
            <div
              v-else
              class="w-3 h-3 rounded-full border border-white/30 transition-all duration-200"
              :class="[
                selectedPoint?.row === point.row &&
                selectedPoint?.col === point.col
                  ? 'ring-2 ring-white scale-125 z-20'
                  : 'group-hover:scale-125 z-10',
              ]"
              :style="{ backgroundColor: point.color }"
            />
          </div>
        </div>

        <!-- Point Editor Popup -->
        <Teleport to="body">
          <div
            v-if="selectedPoint && props.mesh"
            class="fixed z-50 transform -translate-x-1/2 shadow-xl rounded-lg"
            :class="
              popupPosition.placement === 'top' ? '-translate-y-full' : ''
            "
            :style="{
              top: `${popupPosition.top}px`,
              left: `${popupPosition.left}px`,
            }"
          >
            <PointEditor
              :value="props.mesh.points[selectedPoint.row][selectedPoint.col]"
              :row="selectedPoint.row"
              :col="selectedPoint.col"
              @update="updatePoint"
              @close="closeEditor"
            />
          </div>
        </Teleport>

        <template v-if="isCalibrating">
          <div
            v-for="(point, index) in displayPoints"
            :key="index"
            class="absolute w-8 h-8 -ml-4 -mt-4 flex items-center justify-center cursor-move z-10"
            :style="{
              left: point.x + 'px',
              top: point.y + 'px',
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
        <div
          v-if="!isCalibrated"
          class="absolute bottom-3 left-3 flex gap-2 pointer-events-none"
        >
          <Badge
            variant="outline"
            class="bg-black/40 text-zinc-300 border-zinc-700/50 text-[9px] py-0 px-1.5 h-5"
          >
            <Move v-if="!isCalibrating" class="w-2.5 h-2.5 mr-1" />
            <Crosshair v-else class="w-2.5 h-2.5 mr-1" />
            {{ isCalibrating ? "Place markers on corners" : "Pan & Zoom" }}
          </Badge>
        </div>
      </div>
    </div>

    <!-- Status bar (matching MeshGrid Legend height) -->
    <div
      class="mt-4 flex items-center justify-between text-[10px] text-muted-foreground shrink-0 px-4 pb-4"
    >
      <span v-if="isCalibrated">Calibrated</span>
      <span v-else-if="imageUrl">Ready to calibrate</span>
      <span v-else>No image loaded</span>
      <span v-if="imageUrl">{{ transform.scale.toFixed(1) }}x zoom</span>
    </div>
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
