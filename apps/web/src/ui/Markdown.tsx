import "./Markdown.css";
import { Fragment, type ReactNode } from "react";
import { cx } from "./cx.ts";
import { ExternalLink, isSafeUrl } from "./Link.tsx";

/**
 * Markdown people write (a dashboard's text cards), drawn as React elements
 * and nothing else: no HTML in it is ever interpreted, a link is a link only
 * when it is http, https, or mailto, and an image is never loaded (its
 * description is shown instead), so text cannot reach another site or run
 * anything.
 *
 * What it reads: paragraphs, `#` to `###` headings, `-`, `*`, and `1.`
 * lists, `>` quotes, fenced code, `---` rules, `**bold**`, `*italic*` or
 * `_italic_`, `` `code` ``, and `[links](https://...)`.
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return <div className={cx("ui-markdown", className)}>{blocks(text)}</div>;
}

type Block =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string }
  | { kind: "rule" };

/** The blocks of a text, line by line. */
export function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const result: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) result.push({ kind: "paragraph", text: paragraph.join("\n") });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i] ?? "")) code.push(lines[i++] ?? "");
      result.push({ kind: "code", text: code.join("\n") });
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      result.push({
        kind: "heading",
        level: (heading[1]?.length ?? 1) as 1 | 2 | 3,
        text: heading[2] ?? "",
      });
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flush();
      result.push({ kind: "rule" });
      continue;
    }
    const bullet = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      const ordered = /\d/.test(bullet[1] ?? "");
      const last = result[result.length - 1];
      if (last?.kind === "list" && last.ordered === ordered) last.items.push(bullet[2] ?? "");
      else result.push({ kind: "list", ordered, items: [bullet[2] ?? ""] });
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const last = result[result.length - 1];
      if (last?.kind === "quote") last.text += `\n${quote[1] ?? ""}`;
      else result.push({ kind: "quote", text: quote[1] ?? "" });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  return result;
}

function blocks(text: string): ReactNode {
  return parseBlocks(text).map(renderBlock);
}

function renderBlock(block: Block, index: number): ReactNode {
  switch (block.kind) {
    case "heading": {
      // Headings inside a card sit under the card's own: they read as the card's sections.
      const Tag = block.level === 1 ? "h3" : block.level === 2 ? "h4" : "h5";
      return <Tag key={index}>{inline(block.text)}</Tag>;
    }
    case "paragraph":
      return <p key={index}>{inline(block.text)}</p>;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag key={index}>
          {block.items.map((item, at) => (
            <li key={at}>{inline(item)}</li>
          ))}
        </Tag>
      );
    }
    case "quote":
      return <blockquote key={index}>{inline(block.text)}</blockquote>;
    case "code":
      return (
        <pre key={index}>
          <code>{block.text}</code>
        </pre>
      );
    case "rule":
      return <hr key={index} />;
  }
}

/** Inline marks: code, images (as their description), links, bold, italic, and line breaks. */
const INLINE =
  /(`[^`]+`)|(!\[([^\]]*)\]\(([^)\s]*)\))|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*]+)\*\*)|(\*([^*\s][^*]*)\*)|(_([^_\s][^_]*)_)|(\n)/g;

/** The inline marks of a text, as elements. */
export function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) nodes.push(text.slice(last, at));
    last = at + match[0].length;
    const next = key++;
    if (match[1]) nodes.push(<code key={next}>{match[1].slice(1, -1)}</code>);
    else if (match[2] !== undefined) {
      // An image is never loaded: its description stands in its place.
      if (match[3])
        nodes.push(
          <span key={next} className="ui-markdown__image">
            {match[3]}
          </span>,
        );
    } else if (match[5] !== undefined) {
      const label = inline(match[6] ?? "");
      const href = match[7] ?? "";
      nodes.push(
        isSafeUrl(href) ? (
          <ExternalLink key={next} href={href}>
            {label}
          </ExternalLink>
        ) : (
          <Fragment key={next}>{label}</Fragment>
        ),
      );
    } else if (match[8] !== undefined)
      nodes.push(<strong key={next}>{inline(match[9] ?? "")}</strong>);
    else if (match[10] !== undefined) nodes.push(<em key={next}>{inline(match[11] ?? "")}</em>);
    else if (match[12] !== undefined) nodes.push(<em key={next}>{inline(match[13] ?? "")}</em>);
    else if (match[14] !== undefined) nodes.push(<br key={next} />);
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}
