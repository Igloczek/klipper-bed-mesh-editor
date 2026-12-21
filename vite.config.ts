import path from "node:path";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  // Relative asset URLs (and relative `api/` calls in localApi.ts) so the UI also
  // works behind a reverse proxy on a sub-path, e.g. nginx /bed-mesh-editor/.
  base: "./",
  plugins: [vue(), tailwindcss()],
  server: {
    // `bun run dev:server` serves the API on 3737 while Vite serves the UI.
    proxy: { "/api": "http://127.0.0.1:3737" },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
