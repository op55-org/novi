import { createRequire } from "node:module";
import { dirname } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Novi's icons and `theme.js`, which its pages load by name. */
const assets = dirname(createRequire(import.meta.url).resolve("@novi/web/assets/theme.js"));

export default defineConfig({
  plugins: [react()],
  publicDir: assets,
  build: { outDir: "web", rolldownOptions: { input: ["index.html", "public.html"] } },
});
