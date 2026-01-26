<script setup lang="ts">
import { computed, ref } from "vue";
import type { BedMesh } from "@/types/mesh";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import PointEditor from "./PointEditor.vue";

const props = defineProps<{
  mesh: BedMesh;
}>();

const emit = defineEmits<{
  "update:point": [row: number, col: number, value: number];
}>();

const selectedPoint = ref<{ row: number; col: number } | null>(null);

// Get min/max values for color gradient
const minMax = computed(() => {
  let min = Infinity;
  let max = -Infinity;
  for (const row of props.mesh.points) {
    for (const val of row) {
      if (val < min) min = val;
      if (val > max) max = val;
    }
  }
  return { min, max };
});

// Calculate color based on value (blue = low, red = high)
function getPointColor(value: number): string {
  const { min, max } = minMax.value;
  const range = max - min;
  if (range === 0) return "hsl(200, 80%, 50%)";

  const normalized = (value - min) / range;
  // Blue (240) to Red (0) through purple
  const hue = 240 - normalized * 240;
  return `hsl(${hue}, 80%, 50%)`;
}

// Popup positioning state
const containerRef = ref<HTMLDivElement | null>(null);
const popupPosition = ref({ top: 0, left: 0, placement: "bottom" });

function selectPoint(row: number, col: number, event?: MouseEvent) {
  if (selectedPoint.value?.row === row && selectedPoint.value?.col === col) {
    selectedPoint.value = null;
  } else {
    selectedPoint.value = { row, col };

    // Calculate position
    if (event && containerRef.value) {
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
}

function updatePoint(delta: number) {
  if (!selectedPoint.value) return;
  const { row, col } = selectedPoint.value;
  const newValue = props.mesh.points[row][col] + delta;
  emit("update:point", row, col, newValue);
}

function closeEditor() {
  selectedPoint.value = null;
}
</script>

<template>
  <Card
    class="flex-1 flex flex-col min-h-0 bg-card text-card-foreground border-border"
  >
    <CardHeader class="pb-3">
      <CardTitle class="text-lg flex items-center justify-between">
        <span>Mesh Grid: {{ mesh.name }}</span>
        <Badge variant="outline">{{ mesh.xCount }}x{{ mesh.yCount }}</Badge>
      </CardTitle>
    </CardHeader>
    <div
      ref="containerRef"
      class="flex-1 min-h-0 overflow-hidden flex flex-col items-center justify-center p-1 relative"
    >
      <div
        class="grid gap-1 h-full w-auto max-w-full"
        :style="{
          gridTemplateColumns: `repeat(${mesh.xCount}, minmax(0, 1fr))`,
          aspectRatio: `${mesh.xCount} / ${mesh.yCount}`,
        }"
      >
        <template
          v-for="(_, rowInvIdx) in mesh.points"
          :key="mesh.points.length - 1 - rowInvIdx"
        >
          <!-- Invert row index: display last row at top (visual y=max) -->
          <template v-if="mesh.points[mesh.points.length - 1 - rowInvIdx]">
            <button
              v-for="(value, colIdx) in mesh.points[
                mesh.points.length - 1 - rowInvIdx
              ]"
              :key="`${mesh.points.length - 1 - rowInvIdx}-${colIdx}`"
              class="aspect-square rounded-sm flex items-center justify-center text-[10px] sm:text-xs font-mono font-medium text-white shadow-sm transition-all hover:scale-105 hover:shadow-md cursor-pointer border-2"
              :class="[
                selectedPoint?.row === mesh.points.length - 1 - rowInvIdx &&
                selectedPoint?.col === colIdx
                  ? 'border-primary ring-2 ring-primary/50'
                  : 'border-transparent',
              ]"
              :style="{ backgroundColor: getPointColor(value) }"
              @click="
                selectPoint(mesh.points.length - 1 - rowInvIdx, colIdx, $event)
              "
            >
              {{ value.toFixed(2) }}
            </button>
          </template>
        </template>
      </div>

      <!-- Point Editor Popup -->
      <Teleport to="body">
        <div
          v-if="selectedPoint"
          class="fixed z-50 transform -translate-x-1/2 shadow-xl rounded-lg"
          :class="popupPosition.placement === 'top' ? '-translate-y-full' : ''"
          :style="{
            top: `${popupPosition.top}px`,
            left: `${popupPosition.left}px`,
          }"
        >
          <PointEditor
            :value="mesh.points[selectedPoint.row][selectedPoint.col]"
            :row="selectedPoint.row"
            :col="selectedPoint.col"
            @update="updatePoint"
            @close="closeEditor"
          />
        </div>
      </Teleport>
    </div>

    <!-- Legend -->
    <div
      class="mt-4 flex items-center justify-between text-[10px] text-muted-foreground shrink-0 px-4 pb-4"
    >
      <span>Low: {{ minMax.min.toFixed(3) }}</span>
      <div
        class="flex-1 mx-4 h-1.5 rounded-full overflow-hidden"
        style="
          background: linear-gradient(
            to right,
            hsl(240, 80%, 50%),
            hsl(180, 80%, 50%),
            hsl(120, 80%, 50%),
            hsl(60, 80%, 50%),
            hsl(0, 80%, 50%)
          );
        "
      ></div>
      <span>High: {{ minMax.max.toFixed(3) }}</span>
    </div>
  </Card>
</template>
