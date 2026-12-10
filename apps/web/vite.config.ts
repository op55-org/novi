/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// The web app. In development the API is reached through this server, so the
// page and the API share an origin as they do when the server serves the
// built app.
//
// NOVI_WEB_PORT   the port of this development server (default 5173)
// NOVI_API_URL    where `/api` requests and sign-in providers' callbacks
//                 (`/auth/<provider>/callback`) go (default
//                 http://localhost:$NOVI_PORT, the server's own port setting,
//                 or 3000)
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "NOVI_");
  const port = Number(env.NOVI_WEB_PORT ?? 5173);
  const api = env.NOVI_API_URL ?? `http://localhost:${env.NOVI_PORT ?? 3000}`;
  return {
    plugins: [react()],
    server: {
      port,
      strictPort: true,
      proxy: {
        "/api": { target: api, changeOrigin: false },
        "^/auth/[^/]+/callback": { target: api, changeOrigin: false },
      },
    },
    preview: { port, strictPort: true },
    // A placeholder on the page's tags and in <meta property="csp-nonce">,
    // which the server replaces with a nonce of each response's own
    // (apps/server/src/http/web.ts). The development server sends no policy.
    html: { cspNonce: "NOVI_STYLE_NONCE" },
    build: { outDir: "dist", sourcemap: true },
    test: {
      environment: "happy-dom",
      setupFiles: ["./test/setup.ts"],
      // Longer than the wait in test/setup.ts, so a slow wait fails as itself.
      testTimeout: 20_000,
      include: ["test/**/*.test.{ts,tsx}"],
    },
  };
});
