import type { BedMesh } from "@/types/mesh";

/**
 * Parse Klipper bed mesh configuration text
 */
export function parseMesh(input: string): BedMesh | null {
  const lines = input.split("\n");

  // Find mesh name from [bed_mesh XXX] header
  const meshNameMatch = input.match(/\[bed_mesh\s+(\w+)\]/);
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
