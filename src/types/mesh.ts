export interface BedMesh {
  name: string;
  version: number;
  points: number[][];
  xCount: number;
  yCount: number;
  meshXPps: number;
  meshYPps: number;
  algo: string;
  tension: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface MeshPoint {
  row: number;
  col: number;
  value: number;
  originalValue: number;
}
