import { describe, expect, it } from "bun:test";
import {
  BACKLIGHT_PRESETS,
  BACKLIGHT_STORAGE_KEY,
  DEFAULT_BACKLIGHT_COLOR,
  cyclePresetColor,
  findPresetIndex,
  loadBacklightColor,
  normalizeHexColor,
  saveBacklightColor,
} from "@/utils/backlight";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

const throwingStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

describe("backlight presets", () => {
  it("defaults to pure white as the first preset", () => {
    expect(DEFAULT_BACKLIGHT_COLOR).toBe("#ffffff");
    expect(BACKLIGHT_PRESETS[0].color).toBe("#ffffff");
  });

  it("has unique, normalized preset colors", () => {
    const colors = BACKLIGHT_PRESETS.map((p) => p.color);
    expect(new Set(colors).size).toBe(colors.length);
    for (const color of colors) expect(normalizeHexColor(color)).toBe(color);
  });
});

describe("normalizeHexColor", () => {
  it("accepts 3/6 digit hex with or without #", () => {
    expect(normalizeHexColor("#FFF")).toBe("#ffffff");
    expect(normalizeHexColor("abc")).toBe("#aabbcc");
    expect(normalizeHexColor(" #FF8800 ")).toBe("#ff8800");
  });

  it("rejects invalid values", () => {
    for (const bad of [null, undefined, 42, "", "#ff", "#gggggg", "red", "#ffffff00"]) {
      expect(normalizeHexColor(bad)).toBeNull();
    }
  });
});

describe("cyclePresetColor", () => {
  const last = BACKLIGHT_PRESETS.length - 1;

  it("steps forward and backward with wrap-around", () => {
    expect(cyclePresetColor(BACKLIGHT_PRESETS[0].color, 1)).toBe(BACKLIGHT_PRESETS[1].color);
    expect(cyclePresetColor(BACKLIGHT_PRESETS[last].color, 1)).toBe(BACKLIGHT_PRESETS[0].color);
    expect(cyclePresetColor(BACKLIGHT_PRESETS[0].color, -1)).toBe(BACKLIGHT_PRESETS[last].color);
  });

  it("moves from a custom color to the first/last preset", () => {
    expect(findPresetIndex("#123456")).toBe(-1);
    expect(cyclePresetColor("#123456", 1)).toBe(BACKLIGHT_PRESETS[0].color);
    expect(cyclePresetColor("#123456", -1)).toBe(BACKLIGHT_PRESETS[last].color);
  });
});

describe("backlight color persistence", () => {
  it("round-trips a color through storage", () => {
    const storage = memoryStorage();
    saveBacklightColor("#FF0000", storage);
    expect(storage.data.get(BACKLIGHT_STORAGE_KEY)).toBe("#ff0000");
    expect(loadBacklightColor(storage)).toBe("#ff0000");
  });

  it("falls back to the default for missing or corrupt values", () => {
    expect(loadBacklightColor(memoryStorage())).toBe(DEFAULT_BACKLIGHT_COLOR);
    expect(
      loadBacklightColor(memoryStorage({ [BACKLIGHT_STORAGE_KEY]: "nope" })),
    ).toBe(DEFAULT_BACKLIGHT_COLOR);
    expect(loadBacklightColor(null)).toBe(DEFAULT_BACKLIGHT_COLOR);
  });

  it("never throws when storage is unavailable", () => {
    expect(loadBacklightColor(throwingStorage)).toBe(DEFAULT_BACKLIGHT_COLOR);
    expect(() => saveBacklightColor("#ffffff", throwingStorage)).not.toThrow();
  });

  it("ignores invalid colors on save", () => {
    const storage = memoryStorage();
    saveBacklightColor("not-a-color", storage);
    expect(storage.data.size).toBe(0);
  });
});
