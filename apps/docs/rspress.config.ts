import { join } from "node:path";
import { defineConfig } from "@rspress/core";
import { GROUPS, PAGES } from "./src/map.ts";
import { STAGED, siteBase, sitePlugin } from "./src/site.ts";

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
  themeConfig: {
    darkMode: "auto",
    lastUpdated: false,
    sidebar: {
      "/": GROUPS.map((group) => ({
        text: group.title,
        collapsible: true,
        collapsed: group.closed === true,
        items: group.pages.map((page) => ({
          text: page.label ?? page.part ?? page.section ?? page.path,
          link: `/${page.path}`,
        })),
      })),
    },
  },
  plugins: [sitePlugin(PAGES)],
});
