import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// The UI must work behind a reverse proxy on a sub-path (nginx
// `/bed-mesh-editor/` -> 127.0.0.1:3737/), so it may not use root-absolute URLs.
const root = path.resolve(import.meta.dir, "..");

test("localApi calls the API with relative URLs", () => {
  const src = readFileSync(path.join(root, "src/utils/localApi.ts"), "utf8");
  expect(src).not.toMatch(/["'`]\/api\//);
  expect(src).toMatch(/["'`]api\/info/);
});

test("vite builds with a relative base and index.html has no root-absolute links", () => {
  expect(readFileSync(path.join(root, "vite.config.ts"), "utf8")).toMatch(/base:\s*"\.\/"/);
  const html = readFileSync(path.join(root, "index.html"), "utf8");
  expect(html).not.toMatch(/href="\/(?!\/)/);
});
