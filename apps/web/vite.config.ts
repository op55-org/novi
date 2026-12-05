import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The web app. In development the API runs on :3000 and is reached through
// this server, so the page and the API share an origin as they do when the
// server serves the built app.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": { target: "http://localhost:3000", changeOrigin: false } },
  },
  build: { outDir: "dist", sourcemap: true },
});
