import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PageSource } from "./map.ts";
import { fileOf } from "./stage.ts";

/**
 * The screens of the app and the page that explains each
 * (`apps/docs/screens.json`), but for those the page of the screen above
 * them explains too. The site answers `help/<name>.html` for each
 * by sending the reader to that page, so the app needs only the site's
 * address and a screen's name, and a page can move without the app being
 * built again.
 */

export interface Screen {
  /** The name the app asks for: `dashboard`. */
  name: string;
  /** The app's own address of the screen, as its router writes it. */
  route: string;
  /** The part of that screen it is about, in words, where it is not the whole: what "Learn more" would stand beside. */
  at?: string;
  /** The page that explains it, by its address in the map. */
  page: string;
  /** The heading there, by its anchor. */
  anchor?: string;
}

export const SCREENS: Screen[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "../screens.json"), "utf8"),
) as Screen[];

/**
 * The screen whose page explains an address of the app: its own, or the
 * nearest above it that has one, as a group's explains `/admin/groups/$id`.
 * The first page stands above nothing.
 */
export function screenOf(route: string): Screen | undefined {
  for (let at = route; at !== ""; at = at.slice(0, at.lastIndexOf("/"))) {
    const screen = SCREENS.find((each) => each.route === at && each.at === undefined);
    if (screen !== undefined) return screen;
  }
  return undefined;
}

/** The files that send a reader from a screen's name to its page, by their path in the site. */
export function helpPages(pages: readonly PageSource[], base: string): Map<string, string> {
  return new Map(
    SCREENS.map((screen) => {
      const file = fileOf(screen.page, pages)
        .replace(/index\.md$/, "")
        .replace(/\.md$/, ".html");
      const target = `${base}${file}${screen.anchor === undefined ? "" : `#${screen.anchor}`}`;
      return [
        `help/${screen.name}.html`,
        `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${target}">
<title>Novi help</title>
</head>
<body><p><a href="${target}">Open the page</a></p></body>
</html>
`,
      ];
    }),
  );
}
