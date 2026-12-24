import { join } from "node:path";
import { defineConfig } from "@rspress/core";
import { STAGED, sidebar, siteBase, sitePlugin } from "./src/site.ts";

/**
 * The documentation site. Its pages are made from `docs/` before every
 * build (`src/stage.ts`), in the order and under the addresses of
 * `src/map.ts`.
 */
export default defineConfig({
  root: STAGED,
  outDir: "dist/site",
  themeDir: join(import.meta.dirname, "theme"),
  base: siteBase(),
  lang: "en",
  title: "Novi",
  description: "How to use, administer, run, and extend Novi, self-hosted business intelligence.",
  icon: "/favicon.svg",
  logo: { light: "/mark-light.svg", dark: "/mark-dark.svg", width: 28, height: 28 },
  logoText: "Novi",
  // No page is rewritten for language models, and none registers tools with the browser.
  llms: false,
  webMcp: false,
  sitemap: false,
  mediumZoom: false,
  // The generator writes this one in capitals.
  i18nSource: (words) => ({ ...words, outlineTitle: { en: "On this page" } }),
  // Its cache does not know the base: a site built for one path would come out for the last one.
  builderConfig: { performance: { buildCache: false } },
  themeConfig: {
    darkMode: "auto",
    lastUpdated: false,
    sidebar: { "/": sidebar() },
  },
  plugins: [sitePlugin()],
});
