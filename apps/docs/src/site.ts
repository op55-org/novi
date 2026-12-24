import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RspressPlugin, SidebarGroup } from "@rspress/core";
import { faultsOf } from "./built.ts";
import { helpPages } from "./help.ts";
import { GROUPS, type PageGroup, type PageSource } from "./map.ts";
import { pagesOf } from "./pages.ts";
import { DocsError, stage, writeStage } from "./stage.ts";

/** The repository's root. */
export const ROOT = resolve(import.meta.dirname, "../../..");
/** The documents the site publishes. */
export const DOCS = join(ROOT, "docs");
/** The package's own folder. */
const HERE = resolve(import.meta.dirname, "..");
/** The pages as the generator reads them, made anew for each build. */
export const STAGED = join(HERE, "dist/pages");
/** The site as it is published. */
export const SITE = join(HERE, "dist/site");

/** The site's pages by who reads them, of the documents as they are now. */
export const siteGroups = (): PageGroup[] => pagesOf(GROUPS, DOCS);
/** Every page, in the sidebar's order. */
export const sitePages = (): PageSource[] => siteGroups().flatMap((group) => group.pages);

/** The sidebar: each page by its label, or by its title when it has none. */
export function sidebar(): SidebarGroup[] {
  const titles = new Map(
    stage({ docs: DOCS, pages: sitePages() }).map((page) => [page.source.path, page.title]),
  );
  return siteGroups().map((group) => ({
    text: group.title,
    collapsible: true,
    collapsed: group.closed === true,
    items: group.pages.map((page) => ({
      text: page.label ?? titles.get(page.path) ?? page.path,
      link: `/${page.path}`,
    })),
  }));
}

/**
 * The path the site is served under, from `NOVI_DOCS_BASE`: `/` for a host
 * of its own (the default), `/novi/` for a project's page. With or without
 * its slashes, as GitHub's own action gives it.
 */
export function siteBase(given: string | undefined = process.env.NOVI_DOCS_BASE): string {
  const path = (given ?? "").trim().replace(/^\/+|\/+$/g, "");
  return path === "" ? "/" : `/${path}/`;
}

/**
 * The mark for the site's bar, from the app's tab icon: that one follows
 * the reader's system, and the bar follows the theme the reader chose, so
 * each theme has its own.
 */
function marks(): { light: string; dark: string; icon: string } {
  const icon = readFileSync(join(ROOT, "apps/web/public/favicon.svg"), "utf8");
  const light = icon.replace(/\s*<style>[\s\S]*?<\/style>/, "");
  const dark = light.replace(/class="(\w+)" fill="[^"]+"/g, (whole, name: string) => {
    const fill = new RegExp(`\\.${name} \\{ fill: (#\\w+);`).exec(icon)?.[1];
    return fill === undefined ? whole : `class="${name}" fill="${fill}"`;
  });
  return { light, dark, icon };
}

/** Makes the pages, and the few files that are not pages, for the generator to read. */
function prepare(): void {
  writeStage({
    docs: DOCS,
    pages: sitePages(),
    out: STAGED,
    repository: process.env.NOVI_DOCS_REPOSITORY || undefined,
    branch: process.env.NOVI_DOCS_BRANCH || undefined,
  });
  const { light, dark, icon } = marks();
  const files = { "favicon.svg": icon, "mark-light.svg": light, "mark-dark.svg": dark };
  mkdirSync(join(STAGED, "public"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(STAGED, "public", name), text);
  }
}

/**
 * Everything the site does beside what the generator does: makes the pages
 * before it reads them (and again when a document changes, while writing),
 * writes the addresses the app's Help links open, and fails a build whose
 * result has a dead link, a dead anchor, or a request to another host.
 */
export function sitePlugin(): RspressPlugin {
  let watching = false;
  return {
    name: "novi-docs",
    config(config, _utils, isProd) {
      prepare();
      if (!isProd && !watching) {
        watching = true;
        let pending: NodeJS.Timeout | undefined;
        watch(DOCS, { recursive: true }, () => {
          clearTimeout(pending);
          pending = setTimeout(() => {
            try {
              prepare();
            } catch (error) {
              // Half-written documents have dead links: say so and wait for the next save.
              console.error(error instanceof Error ? error.message : error);
            }
          }, 100);
        });
      }
      return config;
    },
    afterBuild(_config, isProd) {
      if (!isProd) return;
      for (const [path, html] of helpPages(sitePages(), siteBase())) {
        const file = join(SITE, path);
        if (existsSync(file)) throw new Error(`Two pages of the site would be ${path}.`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, html);
      }
      const faults = faultsOf(SITE, siteBase());
      if (faults.length > 0) throw new DocsError(faults);
    },
  };
}
