/**
 * Reading Markdown as the site and its checks need it: headings with the
 * anchors GitHub and the site give them, links, and code told apart from
 * prose. It reads lines and spans, not a full grammar, and holds for the
 * Markdown this repository writes: ATX headings, fenced code, inline links.
 */

export interface Heading {
  level: number;
  /** As written, formatting included. */
  text: string;
  /** The anchor within its file, numbered when an earlier heading has the same. */
  slug: string;
  /** Its line in the text, from 0. */
  line: number;
}

/** Whether each line belongs to a fenced block, its fences included. */
export function fenced(lines: readonly string[]): boolean[] {
  let fence: string | null = null;
  return lines.map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (mark === undefined) return false;
      fence = mark;
      return true;
    }
    const closes = mark?.startsWith(fence) === true && line.trim() === mark;
    if (closes) fence = null;
    return true;
  });
}

/** A heading's words without the marks that format them. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|\W)[*_]([^*_]+)[*_](?=\W|$)/g, "$1$2")
    .trim();
}

/** The anchor GitHub (and the site, which follows it) makes of a heading's words. */
export function slugOf(text: string): string {
  return plainText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, "")
    .replaceAll(" ", "-");
}

/** Gives each heading of one page its anchor: a repeated one is numbered from 1. */
export function slugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const plain = slugOf(text);
    let slug = plain;
    while (seen.has(slug)) {
      const next = (seen.get(plain) ?? 0) + 1;
      seen.set(plain, next);
      slug = `${plain}-${next}`;
    }
    seen.set(slug, seen.get(slug) ?? 0);
    return slug;
  };
}

export function headings(text: string): Heading[] {
  const lines = text.split("\n");
  const code = fenced(lines);
  const slug = slugger();
  const found: Heading[] = [];
  lines.forEach((line, at) => {
    if (code[at]) return;
    const match = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (match === null) return;
    const words = match[2] ?? "";
    found.push({ level: (match[1] ?? "").length, text: words, slug: slug(words), line: at });
  });
  return found;
}

/**
 * The text with everything a link or a control's name cannot be in blanked
 * out, position for position: fenced blocks, code spans, and comments.
 */
export function prose(text: string): string {
  const lines = text.split("\n");
  const code = fenced(lines);
  const blank = (part: string) => part.replace(/[^\n]/g, " ");
  return lines
    .map((line, at) => (code[at] ? blank(line) : line))
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, blank);
}

export interface Link {
  /** Where the whole link stands in the text: `[words](target)`. */
  start: number;
  end: number;
  words: string;
  target: string;
  image: boolean;
}

/** Every inline link and picture outside code. */
export function links(text: string): Link[] {
  const readable = prose(text);
  const found: Link[] = [];
  const pattern = /(!?)\[((?:[^[\]]|\[[^\]]*\])*)\]\(([^()\s]+)\)/g;
  for (const match of readable.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    const bang = match[1] ?? "";
    const words = text.slice(start + bang.length + 1, end - (match[3] ?? "").length - 3);
    found.push({ start, end, words, target: match[3] ?? "", image: bang === "!" });
  }
  return found;
}

/** The text with each link replaced by what `write` gives for it. */
export function rewriteLinks(text: string, write: (link: Link) => string): string {
  let out = "";
  let at = 0;
  for (const link of links(text)) {
    out += text.slice(at, link.start) + write(link);
    at = link.end;
  }
  return out + text.slice(at);
}
