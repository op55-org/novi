import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";

/**
 * Reads the built site as a browser and a crawler would, for what the
 * generator cannot promise: that every address in it leads somewhere in
 * it, and that nothing in it is asked of another host.
 */

/** Every file under a folder, as paths from it with forward slashes. */
function filesOf(folder: string): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else found.push(relative(folder, path).split("\\").join("/"));
    }
  };
  walk(folder);
  return found.sort();
}

const unescaped = (text: string) =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** The start tags of a page, each with its attributes; scripts' and styles' text is not read as tags. */
function tagsOf(html: string): { name: string; attributes: Map<string, string> }[] {
  const readable = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2>/gi, "$1</$2>");
  const tags: { name: string; attributes: Map<string, string> }[] = [];
  for (const match of readable.matchAll(
    /<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>/g,
  )) {
    const attributes = new Map<string, string>();
    for (const each of (match[2] ?? "").matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) {
      attributes.set((each[1] ?? "").toLowerCase(), unescaped(each[2] ?? ""));
    }
    tags.push({ name: (match[1] ?? "").toLowerCase(), attributes });
  }
  return tags;
}

/** What a page loads by itself, by the element and the attribute that names it. */
const LOADED: Record<string, readonly string[]> = {
  script: ["src"],
  link: ["href"],
  img: ["src", "srcset"],
  source: ["src", "srcset"],
  iframe: ["src"],
  video: ["src", "poster"],
  audio: ["src"],
  embed: ["src"],
  object: ["data"],
  form: ["action"],
};

const isOutside = (address: string) => /^(?:[a-z][a-z+.-]*:)?\/\//i.test(address);

/** What is wrong with the site built into `folder`, to be served under `base`. */
export function faultsOf(folder: string, base: string): string[] {
  const files = filesOf(folder);
  const known = new Set(files);
  const faults = new Set<string>();
  const pages = new Map<string, ReturnType<typeof tagsOf>>();
  for (const file of files) {
    if (file.endsWith(".html")) pages.set(file, tagsOf(readFileSync(join(folder, file), "utf8")));
  }
  const ids = new Map(
    [...pages].map(([file, tags]) => [
      file,
      new Set(
        tags.flatMap((tag) => [tag.attributes.get("id") ?? "", tag.attributes.get("name") ?? ""]),
      ),
    ]),
  );

  /** The file an address of the site is answered with, or null when none is. */
  const fileAt = (path: string): string | null => {
    const inside = path.replace(/^\/+/, "");
    for (const file of [inside, posix.join(inside, "index.html"), `${inside}.html`]) {
      if (known.has(file)) return file;
    }
    return null;
  };

  for (const [file, tags] of pages) {
    const here = new URL(`http://site${base}${file}`);
    const follow = (address: string, how: string) => {
      const url = new URL(address, here);
      if (!url.pathname.startsWith(base) && `${url.pathname}/` !== base) {
        faults.add(`${file}: ${how} ${address} leaves the site's path, ${base}.`);
        return;
      }
      const target = fileAt(decodeURIComponent(url.pathname.slice(base.length)));
      if (target === null) {
        faults.add(`${file}: ${how} ${address}, which the site does not hold.`);
        return;
      }
      const anchor = decodeURIComponent(url.hash.slice(1));
      if (anchor !== "" && target.endsWith(".html") && !ids.get(target)?.has(anchor)) {
        faults.add(`${file}: ${how} ${address}, and that page has no such anchor.`);
      }
    };
    for (const { name, attributes } of tags) {
      for (const attribute of LOADED[name] ?? []) {
        const value = attributes.get(attribute);
        if (value === undefined || value === "" || value.startsWith("data:")) continue;
        const addresses =
          attribute === "srcset"
            ? value.split(",").map((each) => each.trim().split(/\s+/)[0] ?? "")
            : [value];
        for (const address of addresses) {
          if (isOutside(address)) faults.add(`${file}: loads ${address} from another host.`);
          else follow(address, "loads");
        }
      }
      if (name === "a") {
        const href = attributes.get("href");
        if (href === undefined || isOutside(href)) continue;
        if (/^(mailto|tel):/i.test(href)) continue;
        if (/^[a-z][a-z+.-]*:/i.test(href)) faults.add(`${file}: links to ${href}.`);
        else follow(href, "links to");
      }
      if (name === "img" && attributes.get("alt") === undefined) {
        faults.add(`${file}: a picture has no text (${attributes.get("src")}).`);
      }
    }
  }

  for (const file of files) {
    if (!file.endsWith(".css")) continue;
    const css = readFileSync(join(folder, file), "utf8");
    for (const match of css.matchAll(
      /(?:url\(\s*["']?|@import\s+["'])((?:https?:)?\/\/[^"')\s]+)/g,
    )) {
      faults.add(`${file}: loads ${match[1]} from another host.`);
    }
  }
  return [...faults].sort();
}
