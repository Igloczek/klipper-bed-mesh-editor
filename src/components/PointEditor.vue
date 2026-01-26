<script setup lang="ts">
import { computed } from "vue";
import { Button } from "@/components/ui/button";

const props = defineProps<{
  value: number;
  row: number;
  col: number;
}>();

const emit = defineEmits<{
  update: [delta: number];
  close: [];
}>();

const adjustments = [
  { label: "+0.05", delta: 0.05 },
  { label: "+0.025", delta: 0.025 },
  { label: "+0.01", delta: 0.01 },
  { label: "+0.005", delta: 0.005 },
];

const formattedValue = computed(() => props.value.toFixed(3));
</script>

<template>
  <div
    class="bg-zinc-900 border border-zinc-700 rounded-lg p-3 shadow-xl min-w-80 select-none"
  >
    <!-- Header -->
    <div class="flex items-center justify-between mb-3 px-1">
      <div class="flex items-center gap-2">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          class="h-4 w-4 text-zinc-400"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M4 6h16M4 12h16M4 18h16"
          />
        </svg>
        <span class="text-zinc-100 font-bold text-sm">
          Z-Offset [{{ row }},{{ col }}]: {{ formattedValue }}
        </span>
      </div>
      <button
        @click="emit('close')"
        class="text-zinc-500 hover:text-zinc-300 transition-colors"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          class="h-5 w-5"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M6 18L18 6M6 6l12 12"
          />
        </svg>
      </button>
    </div>

    <!-- Increase buttons -->
    <div class="grid grid-cols-4 gap-1.5 mb-2">
      <Button
        v-for="adj in adjustments"
        :key="adj.label"
        variant="outline"
        class="h-8 bg-zinc-800/50 border-zinc-700/50 hover:bg-zinc-700 text-zinc-100 flex items-center justify-center p-0"
        @click="emit('update', adj.delta)"
      >
        <span class="text-[11px] font-bold">
          {{ adj.label }}
        </span>
      </Button>
    </div>

    <!-- Decrease buttons -->
    <div class="grid grid-cols-4 gap-1.5">
      <Button
        v-for="adj in adjustments"
        :key="'-' + adj.label"
        variant="outline"
        class="h-8 bg-zinc-800/50 border-zinc-700/50 hover:bg-zinc-700 text-zinc-100 flex items-center justify-center p-0"
        @click="emit('update', -adj.delta)"
      >
        <span class="text-[11px] font-bold">
          -{{ adj.label.substring(1) }}
        </span>
      </Button>
    </div>
  </div>
</template>
