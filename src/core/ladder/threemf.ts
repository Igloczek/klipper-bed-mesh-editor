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

/**
 * Where a patch's wall starts: this far from the front-right corner along the
 * front edge, mm (at most half the side). Orca's first-layer zigzag (solid
 * infill along X) always has one end at the front-right corner, whatever the
 * line count's parity (143 of 144 patches of the real 245 mm slice; the other
 * end moves with the parity). Far enough that the wall's prime does not land
 * on the lattice node, close enough that the hop from the wall's end to the
 * infill's start stays under the project's retraction threshold
 * (LADDER_PROJECT_SETTINGS), so the infill starts without a retract and a
 * second prime on the node.
 */
export const SEAM_FROM_CORNER = 4;
/** Width of the painted seam enforcer, mm. */
const SEAM_WIDTH = 1;

/**
 * A ladder patch: the box, with its front face (min Y) split in three and a
 * 1 mm strip SEAM_FROM_CORNER from its right end painted as a seam enforcer
 * (Orca/Bambu `paint_seam`, a TriangleSelector state: "4" = enforcer on an
 * unsplit triangle), so the wall starts and its prime lands mid-edge, not at
 * a corner next to a lattice node. The top and bottom are fans over the same
 * six-vertex outline, so the mesh stays watertight.
 */
export function patchMeshData(r: Rect, h: number) {
  const w = r.x1 - r.x0;
  const c = Math.min(SEAM_FROM_CORNER, w / 2);
  const half = Math.min(SEAM_WIDTH / 2, w / 4);
  // Counter-clockwise outline seen from above; the front edge runs x0 -> x1.
  const ring: [number, number][] = [
    [r.x0, r.y0],
    [r.x1 - c - half, r.y0],
    [r.x1 - c + half, r.y0],
    [r.x1, r.y0],
    [r.x1, r.y1],
    [r.x0, r.y1],
  ];
  const n = ring.length;
  const verts: [number, number, number][] = [...ring.map(([x, y]) => [x, y, 0] as [number, number, number]), ...ring.map(([x, y]) => [x, y, h] as [number, number, number])];
  const tris: { v: [number, number, number]; seam?: boolean }[] = [];
  // Caps: a fan from the back-left corner (the last vertex), which is not on the front edge's line,
  // so no cap triangle is degenerate (a fan from the front-left corner had four of zero area).
  const apex = n - 1;
  for (let i = 0; i < n - 2; i++) {
    tris.push({ v: [apex, i + 1, i] }); // bottom (normal -Z)
    tris.push({ v: [n + apex, n + i, n + i + 1] }); // top (+Z)
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const seam = i === 1; // the painted strip of the front face
    tris.push({ v: [i, j, n + j], seam });
    tris.push({ v: [i, n + j, n + i], seam });
  }
  return { verts, tris };
}

function patchMesh(r: Rect, h: number, cx: number, cy: number): string {
  const { verts, tris } = patchMeshData(r, h);
  return `<mesh><vertices>${verts
    .map(([x, y, z]) => `<vertex x="${fmt(x - cx)}" y="${fmt(y - cy)}" z="${fmt(z)}"/>`)
    .join("")}</vertices><triangles>${tris
    .map(({ v: [a, b, c], seam }) => `<triangle v1="${a}" v2="${b}" v3="${c}"${seam ? ' paint_seam="4"' : ""}/>`)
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
export function frameMeshData(frame: Pick<LadderFrame, "layer1" | "layer2">, layerHeight: number, spots: SeamSpot[] = []) {
  const xs = [...new Set(frame.layer2.flatMap((r) => [r.x0, r.x1]).concat(frame.layer1.flatMap((r) => [r.x0, r.x1]), spots.filter((s) => s.along === "x").flatMap((s) => [s.from, s.to])))].sort((a, b) => a - b);
  const ys = [...new Set(frame.layer2.flatMap((r) => [r.y0, r.y1]).concat(frame.layer1.flatMap((r) => [r.y0, r.y1]), spots.filter((s) => s.along === "y").flatMap((s) => [s.from, s.to])))].sort((a, b) => a - b);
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
  /** Per triangle: painted as a seam enforcer. */
  const seam: boolean[] = [];
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  /** A face normal to Y at y, spanning x0..x1 (or normal to X): inside a seam spot? */
  const painted = (along: "x" | "y", at: number, a0: number, a1: number) => spots.some((s) => s.along === along && near(s.at, at) && s.from <= a0 + 1e-6 && a1 <= s.to + 1e-6);
  // Quad a,b,c,d counter-clockwise seen from outside.
  const quad = (a: number, b: number, c: number, d: number, paint = false) => {
    tris.push([a, b, c], [a, c, d]);
    seam.push(paint, paint);
  };
  for (let k = 0; k < 2; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        if (!at(i, j, k)) continue;
        if (!at(i, j, k - 1)) quad(v(i, j, k), v(i, j + 1, k), v(i + 1, j + 1, k), v(i + 1, j, k)); // bottom (-z)
        if (!at(i, j, k + 1)) quad(v(i, j, k + 1), v(i + 1, j, k + 1), v(i + 1, j + 1, k + 1), v(i, j + 1, k + 1)); // top (+z)
        if (!at(i, j - 1, k)) quad(v(i, j, k), v(i + 1, j, k), v(i + 1, j, k + 1), v(i, j, k + 1), painted("x", ys[j], xs[i], xs[i + 1])); // front (-y)
        if (!at(i, j + 1, k)) quad(v(i, j + 1, k), v(i, j + 1, k + 1), v(i + 1, j + 1, k + 1), v(i + 1, j + 1, k), painted("x", ys[j + 1], xs[i], xs[i + 1])); // back (+y)
        if (!at(i - 1, j, k)) quad(v(i, j, k), v(i, j, k + 1), v(i, j + 1, k + 1), v(i, j + 1, k), painted("y", xs[i], ys[j], ys[j + 1])); // left (-x)
        if (!at(i + 1, j, k)) quad(v(i + 1, j, k), v(i + 1, j + 1, k), v(i + 1, j + 1, k + 1), v(i + 1, j, k + 1), painted("y", xs[i + 1], ys[j], ys[j + 1])); // right (+x)
      }
    }
  }
  return { verts, tris, seam };
}

/** A strip of the frame's side faces painted as a seam enforcer: faces normal to Y at y = `at` from x `from` to `to` (along "x"), or normal to X. */
export interface SeamSpot {
  along: "x" | "y";
  at: number;
  from: number;
  to: number;
}

/**
 * Where the frame's loops should start (v1.5.3): Orca's random seams still
 * put a loop start (a retract, a prime) on a lattice node or on the band
 * next to the sheet's outer edge, where the nozzle later hit the blobs.
 *   - each window (the hole a patch sits in): its back face, SEAM_FROM_CORNER
 *     from its right corner, on both layers;
 *   - each band piece: its inner face (`band` mm from the outer edge), in the
 *     middle of its longest stretch between two lattice seams.
 */
export function frameSeamSpots(layout: LadderLayout): SeamSpot[] {
  const f = layout.frame;
  if (!f) return [];
  const spots: SeamSpot[] = [];
  const half = SEAM_WIDTH / 2;
  for (const p of layout.patches) {
    const c = Math.min(SEAM_FROM_CORNER, (p.cell.x1 - p.cell.x0) / 2);
    const x = p.cell.x1 - c;
    for (const y of new Set([p.rect.y1, p.clear.y1])) spots.push({ along: "x", at: y, from: x - half, to: x + half });
  }
  const { sheet, block } = layout;
  const seamsX = [...new Set(layout.patches.flatMap((p) => [p.cell.x0, p.cell.x1]))];
  const seamsY = [...new Set(layout.patches.flatMap((p) => [p.cell.y0, p.cell.y1]))];
  const keep = layout.params.rib / 2 + 0.3;
  /** Middle of the longest stretch of [a0, a1] clear of the seams (and their ribs). */
  const mid = (a0: number, a1: number, seams: number[]) => {
    const cuts = [a0, ...seams.filter((s) => s > a0 && s < a1).flatMap((s) => [s - keep, s + keep]), a1];
    let best = { len: -1, at: (a0 + a1) / 2 };
    for (let i = 0; i + 1 < cuts.length; i += 2) if (cuts[i + 1] - cuts[i] > best.len) best = { len: cuts[i + 1] - cuts[i], at: (cuts[i] + cuts[i + 1]) / 2 };
    return best.len >= SEAM_WIDTH ? best.at : null;
  };
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  // The band's inner face: the block edge on layer 1; on layer 2 the band also carries the half rib
  // of the block's edge seam, so its inner face lies rib/2 inside the block.
  const h2 = layout.params.rib / 2;
  const inner2 = { x0: block.x0 + h2, y0: block.y0 + h2, x1: block.x1 - h2, y1: block.y1 - h2 };
  for (const [rects, inner] of [[f.layer1, block], [f.layer2, inner2]] as const) {
    for (const r of rects) {
      const wide = r.x1 - r.x0 >= r.y1 - r.y0;
      if (wide && (near(r.y0, sheet.y0) || near(r.y1, sheet.y1))) {
        const front = near(r.y0, sheet.y0);
        const at = front ? inner.y0 : inner.y1;
        const x = mid(Math.max(r.x0, inner.x0), Math.min(r.x1, inner.x1), seamsX);
        if (x !== null && near(front ? r.y1 : r.y0, at)) spots.push({ along: "x", at, from: x - half, to: x + half });
      } else if (!wide && (near(r.x0, sheet.x0) || near(r.x1, sheet.x1))) {
        const left = near(r.x0, sheet.x0);
        const at = left ? inner.x0 : inner.x1;
        const y = mid(Math.max(r.y0, inner.y0), Math.min(r.y1, inner.y1), seamsY);
        if (y !== null && near(left ? r.x1 : r.x0, at)) spots.push({ along: "y", at, from: y - half, to: y + half });
      }
    }
  }
  return spots;
}

function frameMesh(layout: LadderLayout, cx: number, cy: number): string {
  const { verts, tris, seam } = frameMeshData(layout.frame!, layout.params.layerHeight, frameSeamSpots(layout));
  return `<mesh><vertices>${verts
    .map(([x, y, z]) => `<vertex x="${fmt(x - cx)}" y="${fmt(y - cy)}" z="${fmt(z)}"/>`)
    .join("")}</vertices><triangles>${tris.map(([a, b, c], i) => `<triangle v1="${a}" v2="${b}" v3="${c}"${seam[i] ? ' paint_seam="4"' : ""}/>`).join("")}</triangles></mesh>`;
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
      objects.push(`<object id="${id}" name="${xmlEsc(layout.frame!.name)}" type="model">${frameMesh(layout, cx, cy)}</object>`);
      items.push(`<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${fmt(cx)} ${fmt(cy)} 0" printable="1"/>`);
      return;
    }
    const cx = (s.rect.x0 + s.rect.x1) / 2;
    const cy = (s.rect.y0 + s.rect.y1) / 2;
    objects.push(`<object id="${id}" name="${xmlEsc(s.name)}" type="model">${patchMesh(s.rect, h, cx, cy)}</object>`);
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

/**
 * Ladder patches: the wall starts on the painted seam (patchMeshData), not at
 * a corner next to a lattice node (v1.5.2's random seams still put 99 of 144
 * starts within 2 mm of one), and no forced retract when the wall ends
 * (`retract_after_outer_wall` would retract even for the ~4 mm hop to the
 * infill's first corner, and the prime would land on the node).
 */
export const LADDER_PATCH_SETTINGS: Record<string, string> = {
  ...PATCH_BASE_SETTINGS,
  seam_position: "back",
  retract_after_outer_wall: "0",
  brim_type: "no_brim",
};

/**
 * Project (process/filament) settings the ladder should be sliced with. They
 * cannot be set per object, and Orca imports only the objects of a 3MF, so the
 * caller sets them for that project (and reverts them; never saved to a
 * profile), like print_order. Measured on the real 245 mm ladder (Orca, Vyper
 * profile): travel 33.6 m -> 20.4 m, travel moves 4371 -> 1618.
 *   - reduce_crossing_wall 0: "avoid crossing walls" routed travels around
 *     every patch (up to 449 mm for one travel), with the nozzle oozing;
 *   - filament_retraction_minimum_travel 5: no retract (and no second prime)
 *     for the hop from a patch's wall to its infill (~4 mm);
 *   - filament_retract_before_wipe 70% and filament_wipe_distance 2: part of
 *     the retraction happens while wiping, over 2 mm, where the nozzle climbs
 *     (prepare_ladder_gcode), instead of all of it standing still.
 */
export const LADDER_PROJECT_SETTINGS = {
  process: { print_order: "as_obj_list", reduce_crossing_wall: "0" },
  filament: { filament_retraction_minimum_travel: "5", filament_retract_before_wipe: "70%", filament_wipe_distance: "2" },
} as const;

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
  brim_type: "no_brim",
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
