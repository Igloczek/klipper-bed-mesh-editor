/**
 * Backlight mode helpers: preset colors, color normalization, preset cycling
 * and (try/catch-guarded) persistence of the last used color.
 *
 * The backlight view is a full-screen solid color used to photograph a
 * peeled-off single-layer test print against the monitor.
 */

export interface BacklightPreset {
  id: string;
  label: string;
  color: string;
}

export const DEFAULT_BACKLIGHT_COLOR = "#ffffff";
export const BACKLIGHT_STORAGE_KEY = "klipper-bed-mesh-editor:backlight-color";
/** How long the controls stay visible after the last pointer move/tap (or Tab). */
export const BACKLIGHT_CONTROLS_HIDE_MS = 2000;

export const BACKLIGHT_PRESETS: readonly BacklightPreset[] = [
  { id: "white", label: "White", color: "#ffffff" },
  { id: "warm-white", label: "Warm white", color: "#fff1dc" },
  { id: "light-grey", label: "Light grey", color: "#d4d4d4" },
  { id: "grey", label: "Grey", color: "#9a9a9a" },
  { id: "red", label: "Red", color: "#ff0000" },
  { id: "green", label: "Green", color: "#00ff00" },
  { id: "blue", label: "Blue", color: "#0000ff" },
];

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/**
 * Normalizes `#rgb` / `#rrggbb` (case-insensitive, optional `#`) to lowercase
 * `#rrggbb`. Returns null for anything else.
 */
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return null;
  let hex = match[1].toLowerCase();
  if (hex.length === 3) {
    hex = hex
      .split("")
      .map((c) => c + c)
      .join("");
  }
  return `#${hex}`;
}

/** Index of the preset matching `color`, or -1 for a custom color. */
export function findPresetIndex(color: string): number {
  const normalized = normalizeHexColor(color);
  return BACKLIGHT_PRESETS.findIndex((p) => p.color === normalized);
}

/**
 * Returns the color of the next (`direction = 1`) or previous (`-1`) preset,
 * wrapping around. A custom color steps to the first / last preset.
 */
export function cyclePresetColor(current: string, direction: 1 | -1): string {
  const count = BACKLIGHT_PRESETS.length;
  const index = findPresetIndex(current);
  const next =
    index === -1
      ? direction === 1
        ? 0
        : count - 1
      : (index + direction + count) % count;
  return BACKLIGHT_PRESETS[next].color;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Loads the last used color, falling back to the default on any problem. */
export function loadBacklightColor(storage?: StorageLike | null): string {
  try {
    const store = resolveStorage(storage);
    if (!store) return DEFAULT_BACKLIGHT_COLOR;
    return (
      normalizeHexColor(store.getItem(BACKLIGHT_STORAGE_KEY)) ??
      DEFAULT_BACKLIGHT_COLOR
    );
  } catch {
    return DEFAULT_BACKLIGHT_COLOR;
  }
}

/** Persists the color; silently ignores storage errors (private mode, quota). */
export function saveBacklightColor(
  color: string,
  storage?: StorageLike | null,
): void {
  const normalized = normalizeHexColor(color);
  if (!normalized) return;
  try {
    resolveStorage(storage)?.setItem(BACKLIGHT_STORAGE_KEY, normalized);
  } catch {
    // Storage unavailable: the color just won't be remembered.
  }
}
