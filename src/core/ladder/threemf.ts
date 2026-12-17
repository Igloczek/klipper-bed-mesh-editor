/**
 * Minimal 3MF writer for the ladder test: one named object per patch, each a
 * 12-triangle box at its bed position (Z = 0..layerHeight), plus the binding
 * frame `L_frame` (two layers: band + seam strips, then band + wider ribs) as
 * one watertight mesh. The archive is a stored (uncompressed) ZIP, so there
 * are no dependencies.
 */
import { coarsePatchRects, type CoarseLayout } from "./coarse";
import type { LadderFrame, LadderLayout, LadderPatch, Rect } from "./layout";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Stored (method 0) ZIP archive. */
export function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new Uint8Array(30 + name.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0x0800, true); // UTF-8 names
    dv.setUint16(8, 0, true);
    dv.setUint16(10, 0, true);
    dv.setUint16(12, 0x21, true); // 1980-01-01
    dv.setUint32(14, crc, true);
    dv.setUint32(18, f.data.length, true);
    dv.setUint32(22, f.data.length, true);
    dv.setUint16(26, name.length, true);
    local.set(name, 30);
    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, f.data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cd.set(name, 46);
    chunks.push(local, f.data);
    central.push(cd);
    offset += local.length + f.data.length;
  }
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...chunks, ...central, end];
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0));
  let p = 0;
  for (const c of all) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

/** Read the entries of a stored ZIP written by `zipStore` (for tests and round trips). */
export function unzipStore(zip: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  let p = 0;
  while (p + 30 <= zip.length && dv.getUint32(p, true) === 0x04034b50) {
    const size = dv.getUint32(p + 18, true);
    const nameLen = dv.getUint16(p + 26, true);
    const extra = dv.getUint16(p + 28, true);
    const name = dec.decode(zip.subarray(p + 30, p + 30 + nameLen));
    const start = p + 30 + nameLen + extra;
    out.set(name, zip.subarray(start, start + size));
    p = start + size;
  }
  return out;
}

const fmt = (v: number) => String(Number(v.toFixed(4)));

function boxMesh(r: Rect, h: number, cx: number, cy: number): string {
  // Vertices relative to the object's centre; the build item places it.
  const xs = [r.x0 - cx, r.x1 - cx];
  const ys = [r.y0 - cy, r.y1 - cy];
  const v: string[] = [];
  for (const z of [0, h]) for (const y of ys) for (const x of xs) v.push(`<vertex x="${fmt(x)}" y="${fmt(y)}" z="${fmt(z)}"/>`);
  // 0:(x0,y0,0) 1:(x1,y0,0) 2:(x0,y1,0) 3:(x1,y1,0) 4..7 same at z=h. Outward normals.
  const t = [
    [0, 2, 3], [0, 3, 1], // bottom
    [4, 5, 7], [4, 7, 6], // top
    [0, 1, 5], [0, 5, 4], // front (y0)
    [2, 6, 7], [2, 7, 3], // back (y1)
    [0, 4, 6], [0, 6, 2], // left (x0)
    [1, 3, 7], [1, 7, 5], // right (x1)
  ];
  return `<mesh><vertices>${v.join("")}</vertices><triangles>${t
    .map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`)
    .join("")}</triangles></mesh>`;
}

const inside = (rs: Rect[], x: number, y: number) => rs.some((r) => x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1);

/**
 * Indexed triangle mesh of the frame: a solid of voxels on the rectilinear
 * grid of every rect edge, two layers high (layer1 footprint at z 0..h,
 * layer2 at h..2h). Only faces between a solid and an empty voxel are kept,
 * so every edge is shared by exactly two triangles (the holes never touch at
 * a corner, and layer1 and layer2 differ only at the band cuts, which are far
 * apart, so no two voxels meet only along an edge: no edge is shared by four).
 */
export function frameMeshData(frame: Pick<LadderFrame, "layer1" | "layer2">, layerHeight: number) {
  const xs = [...new Set(frame.layer2.flatMap((r) => [r.x0, r.x1]).concat(frame.layer1.flatMap((r) => [r.x0, r.x1])))].sort((a, b) => a - b);
  const ys = [...new Set(frame.layer2.flatMap((r) => [r.y0, r.y1]).concat(frame.layer1.flatMap((r) => [r.y0, r.y1])))].sort((a, b) => a - b);
  const zs = [0, layerHeight, 2 * layerHeight];
  const nx = xs.length - 1;
  const ny = ys.length - 1;
  const solid = new Uint8Array(nx * ny * 2);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const cx = (xs[i] + xs[i + 1]) / 2;
      const cy = (ys[j] + ys[j + 1]) / 2;
      solid[(0 * ny + j) * nx + i] = inside(frame.layer1, cx, cy) ? 1 : 0;
      solid[(1 * ny + j) * nx + i] = inside(frame.layer2, cx, cy) ? 1 : 0;
    }
  }
  const at = (i: number, j: number, k: number) => (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= 2 ? 0 : solid[(k * ny + j) * nx + i]);
  const vid = new Map<number, number>();
  const verts: [number, number, number][] = [];
  const v = (i: number, j: number, k: number) => {
    const key = (k * (ny + 1) + j) * (nx + 1) + i;
    let id = vid.get(key);
    if (id === undefined) {
      id = verts.length;
      vid.set(key, id);
      verts.push([xs[i], ys[j], zs[k]]);
    }
    return id;
  };
  const tris: [number, number, number][] = [];
  // Quad a,b,c,d counter-clockwise seen from outside.
  const quad = (a: number, b: number, c: number, d: number) => {
    tris.push([a, b, c], [a, c, d]);
  };
  for (let k = 0; k < 2; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (!at(i, j, k)) continue;
        if (!at(i, j, k - 1)) quad(v(i, j, k), v(i, j + 1, k), v(i + 1, j + 1, k), v(i + 1, j, k)); // bottom (-z)
        if (!at(i, j, k + 1)) quad(v(i, j, k + 1), v(i + 1, j, k + 1), v(i + 1, j + 1, k + 1), v(i, j + 1, k + 1)); // top (+z)
        if (!at(i, j - 1, k)) quad(v(i, j, k), v(i + 1, j, k), v(i + 1, j, k + 1), v(i, j, k + 1)); // front (-y)
        if (!at(i, j + 1, k)) quad(v(i, j + 1, k), v(i, j + 1, k + 1), v(i + 1, j + 1, k + 1), v(i + 1, j + 1, k)); // back (+y)
        if (!at(i - 1, j, k)) quad(v(i, j, k), v(i, j, k + 1), v(i, j + 1, k + 1), v(i, j + 1, k)); // left (-x)
        if (!at(i + 1, j, k)) quad(v(i + 1, j, k), v(i + 1, j + 1, k), v(i + 1, j + 1, k + 1), v(i + 1, j, k + 1)); // right (+x)
      }
    }
  }
  return { verts, tris };
}

function frameMesh(frame: LadderFrame, layerHeight: number, cx: number, cy: number): string {
  const { verts, tris } = frameMeshData(frame, layerHeight);
  return `<mesh><vertices>${verts
    .map(([x, y, z]) => `<vertex x="${fmt(x - cx)}" y="${fmt(y - cy)}" z="${fmt(z)}"/>`)
    .join("")}</vertices><triangles>${tris.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("")}</triangles></mesh>`;
}

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/**
 * Object order of the 3MF (= OrcaSlicer's object list): ascending offset, so
 * with Others > Intra-layer order = "As object list" the patches most likely
 * to stick print first and the ones most likely to fail last (the fail-safe
 * order `prepareLadderGcode` checks). The frame, printed at offset 0, takes
 * its place among them (before the first positive patch). Within one offset:
 * zones in a serpentine, patches in a serpentine inside each zone, to keep
 * the travel short. The Latin squares (positions) are unchanged: this is
 * only the order of printing.
 */
export function ladderObjectOrder(layout: LadderLayout): (LadderPatch | "frame")[] {
  const { zonesX } = layout.params;
  const n = layout.params.offsets.length;
  const key = (p: LadderPatch) => {
    const zx = p.zy % 2 === 0 ? p.zx : zonesX - 1 - p.zx;
    const j = p.i % 2 === 0 ? p.j : n - 1 - p.j;
    return ((p.zy * zonesX + zx) * n + p.i) * n + j;
  };
  const sorted = [...layout.patches].sort((a, b) => a.offset - b.offset || key(a) - key(b));
  const out: (LadderPatch | "frame")[] = [...sorted];
  if (layout.frame) {
    const at = sorted.findIndex((p) => p.offset > 0);
    out.splice(at < 0 ? sorted.length : at, 0, "frame");
  }
  return out;
}

export function ladderModelXml(layout: LadderLayout): string {
  const h = layout.params.layerHeight;
  const objects: string[] = [];
  const items: string[] = [];
  ladderObjectOrder(layout).forEach((s, i) => {
    const id = i + 1;
    if (s === "frame") {
      const cx = (layout.sheet.x0 + layout.sheet.x1) / 2;
      const cy = (layout.sheet.y0 + layout.sheet.y1) / 2;
      objects.push(`<object id="${id}" name="${xmlEsc(layout.frame!.name)}" type="model">${frameMesh(layout.frame!, h, cx, cy)}</object>`);
      items.push(`<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${fmt(cx)} ${fmt(cy)} 0" printable="1"/>`);
      return;
    }
    const cx = (s.rect.x0 + s.rect.x1) / 2;
    const cy = (s.rect.y0 + s.rect.y1) / 2;
    objects.push(`<object id="${id}" name="${xmlEsc(s.name)}" type="model">${boxMesh(s.rect, h, cx, cy)}</object>`);
    items.push(`<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${fmt(cx)} ${fmt(cy)} 0" printable="1"/>`);
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    '<metadata name="Application">klipper-bed-mesh</metadata>',
    `<metadata name="Title">Bed mesh ladder ${layout.params.zonesX}x${layout.params.zonesY} zones, ${layout.params.offsets.length}x${layout.params.offsets.length} Latin squares</metadata>`,
    `<resources>${objects.join("")}</resources>`,
    `<build>${items.join("")}</build>`,
    "</model>",
  ].join("\n");
}

/**
 * Per-object settings Orca/Bambu read from `Metadata/model_settings.config`
 * (they live in the project, never in a saved profile; checked on real Orca
 * slices: `project_import` applies them).
 *
 * Every object: elephant-foot compensation shrinks every object's first layer
 * by its value on each side: with touching objects that opens a 2 × value gap
 * between all patches (and the frame's strips), which the real v1.1 print
 * showed as grooves. 0 keeps the patches and strips touching.
 *
 * Patches: one wall (the profile's 3 walls around ~400 small squares were
 * ~40% of a v1.2 print) and solid infill along X (lines as long as the patch,
 * fewer turns; first-layer infill on short lines is acceleration-bound).
 */
const PATCH_BASE_SETTINGS: Record<string, string> = {
  elefant_foot_compensation: "0",
  wall_loops: "1",
  solid_infill_direction: "0",
};

/** Ladder patches: random seams (v1.5.2), so the wall does not start and end on a lattice node (the profile's aligned seams put it on a patch corner). */
export const LADDER_PATCH_SETTINGS: Record<string, string> = {
  ...PATCH_BASE_SETTINGS,
  seam_position: "random",
};

/**
 * Frame: its layer-2 ribs rest on the patches, which are other objects, so
 * Orca sees them as overhangs and crawled at overhang speed (v1.2: ~42 min
 * for layer 2): overhang detection and slow-down off. Enough wall loops that
 * the ribs and the band are all walls (no slow, tiny top-surface zigzags),
 * concentric top/bottom for what is left of the band.
 *
 * Classic walls, random seams, no gap fill (v1.5.2): with Arachne, Orca put a
 * ~0.13 mm loop at every one of the 121 inner lattice nodes on layer 2 of the
 * real v1.5.1 slice. Each was a full retract/prime, lift and descent for almost
 * no plastic, which left a blob and a pulled-up spike on every node that the
 * nozzle then hit. 222 of the 370 layer-2 segments started at a node. Classic
 * walls print one loop around each window (no node loops), and random seams
 * keep the loop starts off the nodes (16 of 249). Real slice of the v1.5.1
 * default: 44m42s instead of 48m33s, same filament.
 */
export const LADDER_FRAME_SETTINGS: Record<string, string> = {
  elefant_foot_compensation: "0",
  enable_overhang_speed: "0",
  detect_overhang_wall: "0",
  wall_loops: "5",
  top_surface_pattern: "concentric",
  bottom_surface_pattern: "concentric",
  wall_generator: "classic",
  seam_position: "random",
  gap_fill_target: "nowhere",
};

/**
 * The frame's settings for a layout: walls rib/2 wide (two lines fill a rib
 * exactly: an odd centre line costs a separate pass per seam) when that is a
 * sensible line width for a 0.4 mm nozzle (0.42-0.65 mm, up to ~160%);
 * otherwise the profile's widths. The 1.2 mm default rib and 0.4 mm strip
 * assume a 0.4 mm nozzle; for another nozzle pass rib/strip to match.
 */
export function frameSettings(layout: LadderLayout): Record<string, string> {
  const out = { ...LADDER_FRAME_SETTINGS };
  const w = Math.round((layout.params.rib / 2) * 1000) / 1000;
  if (w >= 0.42 && w <= 0.65) {
    out.outer_wall_line_width = String(w);
    out.inner_wall_line_width = String(w);
  }
  return out;
}

export function ladderModelSettingsXml(layout: LadderLayout): string {
  const meta = (settings: Record<string, string>) =>
    Object.entries(settings)
      .map(([k, v]) => `<metadata key="${k}" value="${xmlEsc(v)}"/>`)
      .join("");
  const objs = ladderObjectOrder(layout).map((p) =>
    p === "frame" ? { name: layout.frame!.name, meta: meta(frameSettings(layout)) } : { name: p.name, meta: meta(LADDER_PATCH_SETTINGS) },
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<config>",
    ...objs.map((o, i) => `<object id="${i + 1}"><metadata key="name" value="${xmlEsc(o.name)}"/>${o.meta}</object>`),
    "</config>",
  ].join("\n");
}

/**
 * Coarse test patches: the ladder's patch settings, plus no brim (brim ears
 * print at offset 0 between the patches: on a nozzle that is far too high
 * they are what peels and gets dragged).
 */
export const COARSE_PATCH_SETTINGS: Record<string, string> = {
  ...PATCH_BASE_SETTINGS,
  brim_type: "no_brim",
};

function settingsXml(objs: { name: string; settings: Record<string, string> }[]) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<config>",
    ...objs.map(
      (o, i) =>
        `<object id="${i + 1}"><metadata key="name" value="${xmlEsc(o.name)}"/>${Object.entries(o.settings)
          .map(([k, v]) => `<metadata key="${k}" value="${xmlEsc(v)}"/>`)
          .join("")}</object>`,
    ),
    "</config>",
  ].join("\n");
}

function package3mf(modelXml: string, layoutName: string, layoutJson: string, settings: string): Uint8Array {
  const enc = new TextEncoder();
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    '<Default Extension="json" ContentType="application/json"/><Default Extension="config" ContentType="text/xml"/></Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
  return zipStore([
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rels) },
    { name: "3D/3dmodel.model", data: enc.encode(modelXml) },
    { name: `Metadata/${layoutName}`, data: enc.encode(layoutJson) },
    { name: "Metadata/model_settings.config", data: enc.encode(settings) },
  ]);
}

/** The coarse test: one object per patch, in print order (ascending offset), each one layer high. */
export function coarseModelXml(layout: CoarseLayout): string {
  const h = layout.params.layerHeight;
  const objects: string[] = [];
  const items: string[] = [];
  layout.patches.forEach((p, i) => {
    const id = i + 1;
    const cx = (p.rect.x0 + p.rect.x1) / 2;
    const cy = (p.rect.y0 + p.rect.y1) / 2;
    const rects = coarsePatchRects(layout, p);
    let mesh: string;
    if (rects.length === 1) mesh = boxMesh(p.rect, h, cx, cy);
    else {
      const { verts, tris } = frameMeshData({ layer1: rects, layer2: [] }, h);
      mesh = `<mesh><vertices>${verts.map(([x, y, z]) => `<vertex x="${fmt(x - cx)}" y="${fmt(y - cy)}" z="${fmt(z)}"/>`).join("")}</vertices><triangles>${tris
        .map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`)
        .join("")}</triangles></mesh>`;
    }
    objects.push(`<object id="${id}" name="${xmlEsc(p.name)}" type="model">${mesh}</object>`);
    items.push(`<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${fmt(cx)} ${fmt(cy)} 0" printable="1"/>`);
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    '<metadata name="Application">klipper-bed-mesh</metadata>',
    `<metadata name="Title">Coarse Z test, ${layout.patches.length} patches ${layout.params.offsets[0]}..${layout.params.offsets[layout.params.offsets.length - 1]} mm</metadata>`,
    `<resources>${objects.join("")}</resources>`,
    `<build>${items.join("")}</build>`,
    "</model>",
  ].join("\n");
}

export function coarse3mf(layout: CoarseLayout): Uint8Array {
  return package3mf(
    coarseModelXml(layout),
    "coarse_layout.json",
    JSON.stringify(layout),
    settingsXml(layout.patches.map((p) => ({ name: p.name, settings: COARSE_PATCH_SETTINGS }))),
  );
}

export function ladder3mf(layout: LadderLayout): Uint8Array {
  const enc = new TextEncoder();
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    '<Default Extension="json" ContentType="application/json"/><Default Extension="config" ContentType="text/xml"/></Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
  return zipStore([
    { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
    { name: "_rels/.rels", data: enc.encode(rels) },
    { name: "3D/3dmodel.model", data: enc.encode(ladderModelXml(layout)) },
    { name: "Metadata/ladder_layout.json", data: enc.encode(JSON.stringify(layout)) },
    { name: "Metadata/model_settings.config", data: enc.encode(ladderModelSettingsXml(layout)) },
  ]);
}
