import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeImage, type RgbaImage } from "@/core/image";

export const FIXTURES = join(import.meta.dir, "..", "fixtures");

export function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

export function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

const cache = new Map<string, RgbaImage>();
export function fixtureImage(name: string): RgbaImage {
  let img = cache.get(name);
  if (!img) {
    img = decodeImage(fixtureBytes(name));
    cache.set(name, img);
  }
  return img;
}

/** A printer.cfg-like file around a mesh block, to test that edits stay in the section. */
export function fakePrinterCfg(meshBlock: string): string {
  return [
    "[printer]",
    "kinematics: cartesian",
    "",
    "[bed_mesh]",
    "mesh_min: 0,0",
    "mesh_max: 245,245",
    "probe_count: 16,16",
    "",
    "#*# <---------------------- SAVE_CONFIG ---------------------->",
    "#*# DO NOT EDIT THIS BLOCK OR BELOW. The contents are auto-generated.",
    "#*#",
    "#*# [extruder]",
    "#*# control = pid",
    "#*# pid_kp = 30.029",
    "#*#",
    meshBlock.trimEnd(),
    "#*#",
    "#*# [bed_mesh other]",
    "#*# version = 1",
    "#*# points =",
    "#*# \t0.000000, 0.000000, 0.000000",
    "#*# \t0.000000, 0.000000, 0.000000",
    "#*# \t0.000000, 0.000000, 0.000000",
    "#*# x_count = 3",
    "#*# y_count = 3",
    "",
  ].join("\n");
}
