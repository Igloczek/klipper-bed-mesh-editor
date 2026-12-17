/**
 * Session persistence: <home>/sessions/<name>/session.json plus the photos and
 * annotated images of each iteration next to it.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Session } from "@/core/history";

export function dataHome(): string {
  return process.env.BED_MESH_HOME || join(homedir(), ".klipper-bed-mesh");
}

export function sanitizeSessionName(name: string): string {
  const clean = name.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 64);
  if (!clean) throw new Error("Invalid session name (use letters, digits, '.', '_' or '-')");
  return clean;
}

export function sessionDir(name: string): string {
  return join(dataHome(), "sessions", sanitizeSessionName(name));
}

export async function loadSession(name: string): Promise<Session | null> {
  const file = join(sessionDir(name), "session.json");
  if (!existsSync(file)) return null;
  return JSON.parse(await readFile(file, "utf8")) as Session;
}

export async function saveSession(session: Session): Promise<string> {
  const dir = sessionDir(session.name);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "session.json");
  // tmp + rename: a crash or a concurrent writer never leaves a half-written session.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(session, null, 1));
  await rename(tmp, file);
  return file;
}

export async function writeSessionFile(name: string, file: string, bytes: Uint8Array): Promise<string> {
  const dir = sessionDir(name);
  await mkdir(dir, { recursive: true });
  const path = join(dir, file);
  await writeFile(path, bytes);
  return path;
}
