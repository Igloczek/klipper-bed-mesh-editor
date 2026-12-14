<script setup lang="ts">
/**
 * Full-screen solid-color "backlight" for photographing a peeled-off
 * single-layer test print held against the monitor. Mounted only while the
 * mode is active (App.vue uses v-if), so mount = enter and unmount = exit.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  BACKLIGHT_CONTROLS_HIDE_MS,
  BACKLIGHT_PRESETS,
  cyclePresetColor,
  loadBacklightColor,
  normalizeHexColor,
  saveBacklightColor,
} from "@/utils/backlight";
import { Button } from "@/components/ui/button";
import { Palette, X } from "lucide-vue-next";

const emit = defineEmits<{
  close: [];
}>();

const root = ref<HTMLElement | null>(null);
const color = ref(loadBacklightColor());
const controlsVisible = ref(true);
const pointerOverControls = ref(false);

let hideTimer: ReturnType<typeof setTimeout> | null = null;
let enteredFullscreen = false;
let closing = false;
let wakeLock: WakeLockSentinel | null = null;
let wakeLockPending = false;
let previousHtmlOverflow = "";
let previousHtmlBackground = "";
let previouslyFocused: HTMLElement | null = null;

watch(color, (value) => {
  saveBacklightColor(value);
  // Paint <html> too, so areas outside the overlay (iOS toolbars, overscroll)
  // match the backlight instead of the app theme.
  document.documentElement.style.backgroundColor = value;
});

const activePresetId = computed(
  () => BACKLIGHT_PRESETS.find((p) => p.color === color.value)?.id ?? null,
);

function setColor(value: string) {
  const normalized = normalizeHexColor(value);
  if (normalized) color.value = normalized;
}

// --- Controls auto-hide ----------------------------------------------------

function clearHideTimer() {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function scheduleHide() {
  clearHideTimer();
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (!pointerOverControls.value) controlsVisible.value = false;
  }, BACKLIGHT_CONTROLS_HIDE_MS);
}

function revealControls() {
  controlsVisible.value = true;
  scheduleHide();
}

function onControlsEnter(event: PointerEvent) {
  // Touch "hover" sticks after a tap; only mice keep the panel pinned.
  if (event.pointerType === "mouse") pointerOverControls.value = true;
}

function onControlsLeave() {
  pointerOverControls.value = false;
  scheduleHide();
}

// --- Fullscreen --------------------------------------------------------------

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};
type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

function fullscreenElement(): Element | null {
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

async function enterFullscreen() {
  const el = root.value as FullscreenElement | null;
  if (!el) return;
  try {
    if (el.requestFullscreen) {
      await el.requestFullscreen({ navigationUI: "hide" });
    } else if (el.webkitRequestFullscreen) {
      await el.webkitRequestFullscreen();
    } else {
      return; // Unsupported (e.g. iPhone Safari): fixed overlay fallback.
    }
    enteredFullscreen = fullscreenElement() === el;
  } catch {
    // Denied or unsupported: the fixed full-viewport overlay still covers the page.
  }
}

async function exitFullscreen() {
  if (!fullscreenElement()) return;
  const doc = document as FullscreenDocument;
  try {
    if (doc.exitFullscreen) await doc.exitFullscreen();
    else await doc.webkitExitFullscreen?.();
  } catch {
    // Already left fullscreen.
  }
}

function onFullscreenChange() {
  if (fullscreenElement() === root.value) {
    enteredFullscreen = true;
    return;
  }
  // The browser handles Esc itself in fullscreen (no keydown reaches us), so
  // leaving fullscreen by any means exits backlight mode.
  if (enteredFullscreen) close();
}

// --- Wake lock -----------------------------------------------------------------

async function requestWakeLock() {
  if (closing || wakeLockPending || !("wakeLock" in navigator)) return;
  if (wakeLock && !wakeLock.released) return;
  wakeLockPending = true;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    if (closing) void sentinel.release();
    else wakeLock = sentinel;
  } catch {
    // Not allowed (battery saver, insecure context, ...): screen may dim.
  } finally {
    wakeLockPending = false;
  }
}

function onVisibilityChange() {
  // The browser releases the lock when the tab is hidden; take it back.
  if (document.visibilityState === "visible") void requestWakeLock();
}

// --- Keyboard --------------------------------------------------------------------

function onKeydown(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const key = event.key;
  if (key === "Tab") {
    trapFocus(event);
  } else if (key === "Escape") {
    event.preventDefault();
    close();
  } else if (key === "ArrowRight" || key === "ArrowDown") {
    event.preventDefault();
    color.value = cyclePresetColor(color.value, 1);
  } else if (key === "ArrowLeft" || key === "ArrowUp") {
    event.preventDefault();
    color.value = cyclePresetColor(color.value, -1);
  } else if (/^[1-9]$/.test(key)) {
    const preset = BACKLIGHT_PRESETS[Number(key) - 1];
    if (preset) {
      event.preventDefault();
      color.value = preset.color;
    }
  }
}

/** Keeps Tab inside the controls (aria-modal) and reveals them on keyboard use. */
const controlsPanel = ref<HTMLElement | null>(null);

function trapFocus(event: KeyboardEvent) {
  event.preventDefault();
  const wasHidden = !controlsVisible.value;
  revealControls();
  const focusables = Array.from(
    controlsPanel.value?.querySelectorAll<HTMLElement>("button, input") ?? [],
  );
  if (!focusables.length) return;
  const current = focusables.indexOf(document.activeElement as HTMLElement);
  const step = event.shiftKey ? -1 : 1;
  const next =
    wasHidden || current === -1
      ? event.shiftKey
        ? focusables.length - 1
        : 0
      : (current + step + focusables.length) % focusables.length;
  // Controls lose `inert` on the next render; focus after it.
  void nextTick(() => focusables[next]?.focus());
}

// --- Lifecycle -------------------------------------------------------------------

function close() {
  if (closing) return;
  closing = true;
  emit("close");
}

onMounted(async () => {
  previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const html = document.documentElement;
  previousHtmlOverflow = html.style.overflow;
  previousHtmlBackground = html.style.backgroundColor;
  html.style.overflow = "hidden";
  html.style.backgroundColor = color.value;
  window.addEventListener("keydown", onKeydown);
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  document.addEventListener("visibilitychange", onVisibilityChange);
  scheduleHide();
  await nextTick();
  root.value?.focus({ preventScroll: true });
  void requestWakeLock();
  await enterFullscreen();
});

onBeforeUnmount(() => {
  closing = true;
  clearHideTimer();
  window.removeEventListener("keydown", onKeydown);
  document.removeEventListener("fullscreenchange", onFullscreenChange);
  document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  document.documentElement.style.overflow = previousHtmlOverflow;
  document.documentElement.style.backgroundColor = previousHtmlBackground;
  if (wakeLock && !wakeLock.released) void wakeLock.release();
  wakeLock = null;
  // Leaving fullscreen resets focus, so restore it once that has settled.
  const restoreTarget = previouslyFocused;
  void exitFullscreen().then(() => restoreTarget?.focus({ preventScroll: true }));
});
</script>

<template>
  <Teleport to="body">
    <div
      ref="root"
      tabindex="-1"
      role="dialog"
      aria-modal="true"
      aria-label="Backlight mode"
      data-testid="backlight-overlay"
      :data-controls-visible="controlsVisible"
      class="fixed inset-0 z-[100] overflow-hidden overscroll-none outline-none select-none touch-manipulation"
      :class="{ 'cursor-none': !controlsVisible }"
      :style="{ backgroundColor: color }"
      @pointermove="revealControls"
      @pointerdown="revealControls"
    >
      <div
        data-testid="backlight-controls"
        :inert="!controlsVisible"
        class="absolute inset-x-0 bottom-0 flex justify-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))] transition-opacity duration-300"
        :class="controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'"
      >
        <div
          ref="controlsPanel"
          class="flex flex-wrap items-center justify-center gap-2 rounded-xl border border-border bg-card/95 text-card-foreground shadow-2xl px-3 py-2 backdrop-blur max-w-full"
          @pointerenter="onControlsEnter"
          @pointerleave="onControlsLeave"
        >
          <div class="flex items-center gap-1.5" role="group" aria-label="Backlight color presets">
            <button
              v-for="(preset, index) in BACKLIGHT_PRESETS"
              :key="preset.id"
              type="button"
              :data-testid="`backlight-preset-${preset.id}`"
              :aria-label="`${preset.label} (${index + 1})`"
              :aria-pressed="activePresetId === preset.id"
              :title="`${preset.label} — key ${index + 1}`"
              class="h-8 w-8 sm:h-7 sm:w-7 rounded-full border border-border shadow-xs outline-none transition-transform hover:scale-110 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              :class="
                activePresetId === preset.id
                  ? 'ring-2 ring-primary ring-offset-2 ring-offset-card'
                  : ''
              "
              :style="{ backgroundColor: preset.color }"
              @click="color = preset.color"
            />
          </div>

          <div class="hidden sm:block h-6 w-px bg-border mx-0.5"></div>

          <label
            class="relative flex h-8 items-center gap-1.5 rounded-md border border-input px-2 text-xs font-medium cursor-pointer hover:bg-accent hover:text-accent-foreground"
            :class="activePresetId === null ? 'ring-2 ring-primary' : ''"
            title="Custom color"
          >
            <Palette class="h-3.5 w-3.5" />
            <span class="hidden sm:inline">Custom</span>
            <span
              class="h-4 w-4 rounded-sm border border-border"
              :style="{ backgroundColor: color }"
            ></span>
            <input
              type="color"
              data-testid="backlight-custom-color"
              aria-label="Custom backlight color"
              class="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              :value="color"
              @input="setColor(($event.target as HTMLInputElement).value)"
            />
          </label>

          <span class="hidden md:inline text-[11px] text-muted-foreground px-1">
            ←/→ or 1–{{ BACKLIGHT_PRESETS.length }} presets · Esc exits
          </span>

          <Button
            variant="outline"
            size="sm"
            data-testid="backlight-exit"
            class="h-8 gap-1.5 text-xs"
            @click="close"
          >
            <X class="h-3.5 w-3.5" />
            <span>Exit</span>
          </Button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
