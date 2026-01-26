<script setup lang="ts">
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

defineProps<{
  modelValue: string;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  parse: [];
}>();
</script>

<template>
  <Card class="h-full">
    <CardHeader class="pb-3">
      <CardTitle class="text-lg">Bed Mesh Input</CardTitle>
    </CardHeader>
    <CardContent class="space-y-3">
      <Textarea
        :model-value="modelValue"
        @update:model-value="
          (val: string | number) => emit('update:modelValue', String(val))
        "
        placeholder="Paste your Klipper bed mesh configuration here..."
        class="min-h-50 font-mono text-xs"
      />
      <Button @click="emit('parse')" class="w-full"> Parse Mesh </Button>
    </CardContent>
  </Card>
</template>
