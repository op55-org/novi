import { resolve } from "node:path";
import type { Plugin, Rolldown } from "vite";

/**
 * Which files the build puts the code in. By itself the bundler makes a
 * file of each set of modules that the same pages and charts share, and
 * the charts share theirs in so many ways that a dashboard would be about
 * eighty files. A browser fetches six at a time over HTTP/1.1, so far from
 * the server a screen opened for the first time waits on their number more
 * than on their size (docs/architecture.md, "Web app").
 *
 * The rules are of where a module is needed, never of its name: a new
 * chart or page takes its place with no line here.
 * `scripts/walkthroughs/first-opening.mjs` holds what each kind of screen
 * loads.
 */

/** What draws: Herceg, and the charts made with it. */
const DRAWING = /[\\/](node_modules[\\/]@?herceg|packages[\\/]viz[\\/]src)[\\/]/;

/**
 * What so many charts and pages share, nearly all there are, is what drawing itself takes, one
 * file: every module one of these imports is shared by as many, so the file needs none of the
 * others, and no two import each other. With fewer it holds what only drawings take, which the
 * page of a new question would load too.
 */
const DRAWN_WITH = 35;

/** A drawing module that so many charts and pages share is grouped; one of fewer is left to them. */
const SHARED_BY = 5;

/**
 * The least source, in bytes, of a file of shared drawing code: a smaller
 * one joins the one needed by most of the same charts. More would save a
 * few files and make charts load what others draw with.
 */
const LEAST_SHARED = 50_000;

/** The pages of a build, as its `input` names them. */
export interface Pages {
  /** The app's own page. */
  app: string;
  /** The page of a public link's visitor, which runs none of the app. */
  visitor: string;
}

/** What `start` leads to by `next`, itself left out unless something leads back to it. */
function reachedFrom(start: string, next: (name: string) => readonly string[]): Set<string> {
  const found = new Set(next(start));
  for (const name of found) for (const each of next(name)) found.add(each);
  return found;
}

/** The modules a page imports, and those it may load `later` too. */
function neededBy(page: string, context: Rolldown.ChunkingContext, later: boolean): Set<string> {
  return reachedFrom(page, (id) => {
    const module = context.getModuleInfo(id);
    if (!module) return [];
    return later ? [...module.importedIds, ...module.dynamicallyImportedIds] : module.importedIds;
  }).add(page);
}

/**
 * The build step that groups the code of `pages`. It refuses a build where
 * loading one page's code would start the other page, or where files
 * import each other in a circle, whose code would run before what it needs.
 */
export function chunks(pages: Pages): Plugin {
  let entries = pages;
  let needed: { atOnce: Set<string>; app: Set<string>; visitor: Set<string> } | undefined;

  /** The file a module that a page needs at once is in, or null for the bundler to say. */
  function first(id: string, context: Rolldown.ChunkingContext): string | null {
    needed ??= {
      atOnce: neededBy(entries.app, context, false),
      app: neededBy(entries.app, context, true),
      visitor: neededBy(entries.visitor, context, true),
    };
    if (!needed.visitor.has(id)) return "app";
    if (!needed.app.has(id)) return "visitor";
    // Where the app needs it later, and the visitor's page alone at once, it is not every screen's.
    return needed.atOnce.has(id) ? "base" : null;
  }

  return {
    name: "novi-chunks",
    apply: "build",
    config: () => ({
      build: {
        rolldownOptions: {
          output: {
            // The bundler names a shared file after everything that shares it.
            chunkFileNames: ({ name }) => `assets/${name.split("~")[0]}-[hash].js`,
            codeSplitting: {
              // With what a module imports taken along, both pages' own code would mix.
              includeDependenciesRecursively: false,
              groups: [
                { name: first, debugName: "first", tags: ["$initial"], priority: 3 },
                { name: "drawing", test: DRAWING, minShareCount: DRAWN_WITH, priority: 2 },
                {
                  name: "charts",
                  test: DRAWING,
                  minShareCount: SHARED_BY,
                  entriesAware: true,
                  entriesAwareMergeThreshold: LEAST_SHARED,
                  priority: 1,
                },
              ],
            },
          },
        },
      },
    }),
    configResolved({ root }) {
      entries = { app: resolve(root, pages.app), visitor: resolve(root, pages.visitor) };
    },
    buildStart() {
      needed = undefined;
    },
    generateBundle(_options, bundle) {
      const files = new Map(
        Object.values(bundle).flatMap((file) =>
          file.type === "chunk" ? [[file.fileName, file] as const] : [],
        ),
      );
      const imports = (name: string) => files.get(name)?.imports ?? [];
      const loads = (name: string) => [
        ...imports(name),
        ...(files.get(name)?.dynamicImports ?? []),
      ];
      for (const [name, { isEntry }] of files) {
        if (reachedFrom(name, imports).has(name)) this.error(`${name} imports itself in a circle.`);
        if (!isEntry) continue;
        for (const other of reachedFrom(name, loads)) {
          if (other !== name && files.get(other)?.isEntry) {
            this.error(`Loading ${name} would start ${other}, another page.`);
          }
        }
      }
    },
  };
}
