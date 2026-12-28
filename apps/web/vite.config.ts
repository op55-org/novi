/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { chunks } from "./chunks.ts";
import { precompress } from "./precompress.ts";

// The web app. In development the API is reached through this server, so the
// page and the API share an origin as they do when the server serves the
// built app.
//
// NOVI_WEB_PORT   the port of this development server (default 5173)
// NOVI_API_URL    where `/api` requests, sign-in providers' callbacks
//                 (`/auth/<provider>/callback`), and what agents and apps
//                 call (`/mcp`, `/oauth`, `/.well-known`) go (default
//                 http://localhost:$NOVI_PORT, the server's own port setting,
//                 or 3000)
const PAGES = { app: "index.html", visitor: "public.html" };

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "NOVI_");
  const port = Number(env.NOVI_WEB_PORT ?? 5173);
  const api = env.NOVI_API_URL ?? `http://localhost:${env.NOVI_PORT ?? 3000}`;
  return {
    plugins: [react(), chunks(PAGES), precompress()],
    server: {
      port,
      strictPort: true,
      proxy: {
        "/api": { target: api, changeOrigin: false },
        "^/auth/[^/]+/callback": { target: api, changeOrigin: false },
        "^/(mcp|oauth|\\.well-known)(/|$)": { target: api, changeOrigin: false },
      },
    },
    preview: { port, strictPort: true },
    build: {
      outDir: "dist",
      // One stylesheet for every page: all of it is 20 KB as it is sent, where a dashboard would
      // ask for seven files of 17, and its rules keep one order whatever was opened first.
      cssCodeSplit: false,
      // Beside the code and not named in it: a server that has them left out is asked for none.
      sourcemap: "hidden",
      // The licences of what is bundled, for the image's list (scripts/build-server.mjs).
      license: { fileName: ".vite/license.json" },
      rolldownOptions: { input: Object.values(PAGES) },
    },
    test: {
      environment: "happy-dom",
      setupFiles: ["./test/setup.ts"],
      // For a test that hangs: no busy machine reaches it, and no test needs one of its own.
      // Far longer than the wait in test/setup.ts, so a wait for what never comes fails as itself.
      testTimeout: 300_000,
      hookTimeout: 300_000,
      include: ["test/**/*.test.{ts,tsx}"],
      // Drawing a page makes much that is dropped at once: with more room for what is new, the
      // time spent clearing it is a third.
      execArgv: ["--max-semi-space-size=64"],
    },
  };
});
