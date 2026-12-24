import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Novi's icons and `theme.js`, from this folder.
  publicDir: "../../public",
  build: { rolldownOptions: { input: ["index.html", "public.html"] } },
});
