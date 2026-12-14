import type { BedMesh } from "@/types/mesh";

/**
 * Parse Klipper bed mesh configuration text
 */
export function parseMesh(input: string): BedMesh | null {
  const lines = input.split("\n");

  // Find mesh name from [bed_mesh XXX] header
  const meshNameMatch = input.match(/\[bed_mesh\s+([^\]]+?)\s*\]/);
  const name = meshNameMatch ? meshNameMatch[1] : "default";

  // Parse key-value pairs
  const getValue = (key: string): string | null => {
    const regex = new RegExp(`#\\*#\\s*${key}\\s*=\\s*(.+)`);
    for (const line of lines) {
      const match = line.match(regex);
      if (match) return match[1].trim();
    }
    return null;
  };

  // Parse points matrix
  const points: number[][] = [];
  let inPoints = false;

  for (const line of lines) {
    if (line.includes("points =")) {
      inPoints = true;
      continue;
    }

    if (inPoints) {
      // Check if line contains point values (starts with #*# and tab, contains numbers)
      if (line.match(/^#\*#\s+\t?-?\d/)) {
        const values = line
          .replace("#*#", "")
          .trim()
          .split(",")
          .map((v) => parseFloat(v.trim()))
          .filter((v) => !isNaN(v));

        if (values.length > 0) {
          points.push(values);
        }
      } else if (line.match(/^#\*#\s+\w+\s*=/)) {
        // Hit next parameter, stop parsing points
        inPoints = false;
      }
    }
  }

  if (points.length === 0) {
    return null;
  }

  return {
    name,
    version: parseInt(getValue("version") || "1"),
    points,
    xCount: parseInt(getValue("x_count") || String(points[0]?.length || 0)),
    yCount: parseInt(getValue("y_count") || String(points.length)),
    meshXPps: parseInt(getValue("mesh_x_pps") || "2"),
    meshYPps: parseInt(getValue("mesh_y_pps") || "2"),
    algo: getValue("algo") || "lagrange",
    tension: parseFloat(getValue("tension") || "0.2"),
    minX: parseFloat(getValue("min_x") || "0"),
    maxX: parseFloat(getValue("max_x") || "0"),
    minY: parseFloat(getValue("min_y") || "0"),
    maxY: parseFloat(getValue("max_y") || "0"),
  };
}

/**
 * Serialize bed mesh to Klipper configuration format
 */
export function serializeMesh(mesh: BedMesh): string {
  const lines: string[] = [];

  lines.push(`#*# [bed_mesh ${mesh.name}]`);
  lines.push(`#*# version = ${mesh.version}`);
  lines.push("#*# points =");

  for (const row of mesh.points) {
    const formattedValues = row.map((v) => v.toFixed(6)).join(", ");
    lines.push(`#*# \t${formattedValues}`);
  }

  lines.push(`#*# x_count = ${mesh.xCount}`);
  lines.push(`#*# y_count = ${mesh.yCount}`);
  lines.push(`#*# mesh_x_pps = ${mesh.meshXPps}`);
  lines.push(`#*# mesh_y_pps = ${mesh.meshYPps}`);
  lines.push(`#*# algo = ${mesh.algo}`);
  lines.push(`#*# tension = ${mesh.tension}`);
  lines.push(`#*# min_x = ${mesh.minX}`);
  lines.push(`#*# max_x = ${mesh.maxX}`);
  lines.push(`#*# min_y = ${mesh.minY}`);
  lines.push(`#*# max_y = ${mesh.maxY}`);

  return lines.join("\n");
}

const SECTION_RE = /^#\*#\s*\[([^\]]+)\]\s*$/;

/** Line range [start, end) of the `#*# [bed_mesh <name>]` section in a printer.cfg (or bare block). */
function findMeshSection(text: string, name: string): { lines: string[]; start: number; end: number } | null {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => {
    const m = l.match(SECTION_RE);
    return !!m && m[1].trim().replace(/\s+/g, " ") === `bed_mesh ${name}`;
  });
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && /^#\*#/.test(lines[end]) && !SECTION_RE.test(lines[end])) end++;
  // Keep the separating "#*#" blank line(s) outside the section.
  while (end > start + 1 && /^#\*#\s*$/.test(lines[end - 1])) end--;
  return { lines, start, end };
}

/**
 * Extract the `#*# [bed_mesh <name>]` block (default profile: the first one
 * found) from a full printer.cfg or a pasted block. Returns null if absent.
 */
export function extractMeshBlock(text: string, name?: string): string | null {
  const profile = name ?? text.match(/^#\*#\s*\[bed_mesh\s+([^\]\s]+)\s*\]/m)?.[1];
  if (!profile) return null;
  const s = findMeshSection(text, profile);
  return s ? s.lines.slice(s.start, s.end).join("\n") : null;
}

/**
 * Replace only the `#*# [bed_mesh <name>]` section of a printer.cfg with
 * `block`; every other byte of the file is preserved. Throws if the section is
 * missing (we never append new sections).
 */
export function replaceMeshBlock(cfg: string, name: string, block: string): string {
  const s = findMeshSection(cfg, name);
  if (!s) throw new Error(`Section [bed_mesh ${name}] not found in printer.cfg`);
  const out = [...s.lines.slice(0, s.start), ...block.replace(/\n+$/, "").split("\n"), ...s.lines.slice(s.end)];
  return out.join("\n");
}

/**
 * Replace only the point rows of a `#*# [bed_mesh …]` block, keeping every
 * other line (geometry, algo, counts) byte-for-byte.
 */
export function replaceMeshPoints(block: string, points: number[][]): string {
  const lines = block.split("\n");
  const start = lines.findIndex((l) => /^#\*#\s*points\s*=/.test(l));
  if (start < 0) throw new Error("Mesh block has no `points =` line");
  let end = start + 1;
  while (end < lines.length && /^#\*#\s+-?\d/.test(lines[end]) && !/^#\*#\s*\w+\s*=/.test(lines[end])) end++;
  const rows = points.map((row) => `#*# \t${row.map((v) => v.toFixed(6)).join(", ")}`);
  return [...lines.slice(0, start + 1), ...rows, ...lines.slice(end)].join("\n");
}
