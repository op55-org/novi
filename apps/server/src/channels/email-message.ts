import { linkDestination, newId, REPORT_LIMITS } from "@novi/core";
import { escapeText } from "@novi/viz";
import type { Report } from "../subscriptions/message.ts";
import { messageContent } from "../subscriptions/text.ts";

/** A complete MIME message before encoding. */
export interface Message {
  id: string;
  subject: string;
  text: string;
  html: string;
  files: { filename: string; content: Buffer; contentType: string; cid?: string }[];
  unsubscribe?: string;
}
const paragraph = (s: string) => `<p>${escapeText(s)}</p>`;
const link = (url: string, text: string) =>
  `<a style="color:#0b5c66;unicode-bidi:isolate" href="${escapeText(url)}">${escapeText(text)}</a>`;
const heading = (s: string) => `<h2 style="font-size:18px;margin:24px 0 8px">${escapeText(s)}</h2>`;
const omitted = (rest?: boolean) =>
  rest
    ? "This part and the rest of the report did not fit in the message. Open it in Novi."
    : "This part did not fit in the message. Open it in Novi.";

/** The collector and the final formatter charge the same encoded parts.
 * A fresh counter belongs to one recipient and one attempt. */
export function emailBudget(url: string, from: string) {
  const domain = from.slice(from.lastIndexOf("@") + 1);
  const open = url.length > 65536 ? (url.split("?")[0] ?? url) : url;
  let room = REPORT_LIMITS.messageBytes - 65536 - 8 * Buffer.byteLength(open);
  return (part: Report["parts"][number]) => {
    let plain: string, rich: string, file: Message["files"][number] | undefined;
    switch (part.kind) {
      case "omitted":
        return null;
      case "heading":
      case "text":
        plain = part.text;
        rich = part.kind === "heading" ? heading(plain) : paragraph(plain);
        break;
      case "link": {
        const target = linkDestination(part.url);
        // A new paragraph ends any directional override in a plain-text label.
        plain = target ? `${part.label}\n${target.href}` : part.label;
        rich = target
          ? `<p style="direction:ltr">${link(target.href, part.label)} (${escapeText(target.host)})</p>`
          : paragraph(part.label);
        break;
      }
      case "table": {
        const panels: string[] = [];
        const rows: string[] = [];
        // Repeat the row label beside at most two measures in each phone-width table.
        const width = part.lines[0]?.length ?? 0;
        const number = (value: string, j: number) =>
          /\p{Nd}/u.test(value) &&
          (part.align[j] === "end" || /^[+−-]?[\p{Nd},.' %]+$/u.test(value));
        // Reserve space for unbroken digits, padding and the row heading.
        // A value that cannot fit even alone stays whole in Novi.
        const digits = Array.from({ length: width }, (_, j) =>
          Math.max(
            0,
            ...part.lines.slice(1).map((line) => {
              const value = line[j] ?? "";
              return number(value, j) && value.length <= 25 ? value.length : 0;
            }),
          ),
        );
        let omittedNumber = false;
        for (let start = 1; start < Math.max(width, 2); ) {
          const columns = [0];
          let used = digits[0] ?? 0;
          if (width < 2) start++;
          while (start < width && columns.length < 3) {
            const size = digits[start] ?? 0;
            if (columns.length > 1 && used + size > 26) break;
            columns.push(start++);
            used += size;
          }
          const body = part.lines.map((line, i) => {
            const tag = i ? "td" : "th";
            const words: string[] = [];
            const cells = columns.map((j) => {
              let value = line[j] ?? "";
              const numeric = i && number(value, j);
              if (
                numeric &&
                (value.length > 25 || (j !== 0 && value.length + (digits[0] ?? 0) > 26))
              ) {
                omittedNumber = true;
                value = "…";
              }
              words.push(value);
              const align =
                part.align[j] === "end" ? "right" : part.align[j] === "center" ? "center" : "left";
              const wrap = numeric ? "white-space:nowrap" : "overflow-wrap:anywhere";
              return `<${tag} style="padding:6px;text-align:${align};font-variant-numeric:tabular-nums;border-bottom:1px solid #d8dfde;${wrap}">${escapeText(value)}</${tag}>`;
            });
            rows.push(words.join(" | "));
            return `<tr>${cells.join("")}</tr>`;
          });
          panels.push(
            `<table style="border-collapse:collapse;width:100%;font-size:14px;margin-bottom:16px">${body.join("")}</table>`,
          );
          rows.push("");
        }
        const notes = omittedNumber
          ? [...part.notes, "Some numbers were too long to show. Open in Novi for the whole table."]
          : part.notes;
        const { title = "", description = "" } = part;
        const named = [title, description].filter(Boolean);
        plain = [...named, ...(named.length ? [""] : []), ...rows, ...notes].join("\n");
        rich = [
          title && heading(title),
          description && paragraph(description),
          ...panels,
          ...notes.map(paragraph),
        ].join("");
        break;
      }
      case "picture": {
        const cid = `${newId()}@${domain}`;
        plain = [part.title, part.summary, part.description].filter(Boolean).join("\n");
        rich = `<img src="cid:${cid}" alt="${escapeText(part.title)}" width="560" style="display:block;width:100%;height:auto">${paragraph(part.description)}`;
        file = {
          filename: "chart.png",
          cid,
          contentType: "image/png",
          content: Buffer.from(
            part.content.buffer,
            part.content.byteOffset,
            part.content.byteLength,
          ),
        };
        break;
      }
      case "csv":
        plain = "";
        rich = "";
        file = { filename: "answer.csv", contentType: "text/csv", content: part.content };
    }
    // Allow quoted-printable's worst case for text and folded base64 for files.
    const size =
      3.2 * (Buffer.byteLength(plain) + Buffer.byteLength(rich)) +
      1.38 * (file?.content.length ?? 0);
    if (size > room) return null;
    room -= size;
    return { plain, rich, file };
  };
}

/** Budget encoded bytes for both alternatives and attachments, leaving room for MIME boundaries, headers and omission notices. */
export function emailMessage(
  {
    id,
    report: source,
    token,
    origin,
  }: { id: string; report: Report; token: string; origin: string },
  from: string,
): Message {
  const report = messageContent(source);
  const { title, name, owner } = report;
  const encode = emailBudget(report.open, from);
  const files: Message["files"] = [];
  const text: string[] = [title],
    html: string[] = [];
  const stop = `${origin}/unsubscribe#${token}`;
  const reason = `${owner} subscribed you to ${name}.`;
  const open = report.open.length > 65536 ? (report.open.split("?")[0] ?? origin) : report.open;

  const say = (line: string) => {
    text.push(line);
    html.push(paragraph(line));
  };
  if (open !== report.open) say("The filter values did not fit in the link. Set them in Novi.");
  for (const part of report.parts) {
    const next = encode(part);
    if (!next) {
      say(omitted(part.kind === "omitted" && part.rest));
      continue;
    }
    const { plain, rich, file } = next;
    if (plain) text.push(plain);
    html.push(rich);
    if (file) files.push(file);
  }
  return {
    id,
    subject: title,
    files,
    unsubscribe: `${origin}/unsubscribe?token=${token}`,
    text: [...text, `Open in Novi ${open}`, `${reason} Stop receiving ${stop}`].join("\n\n"),
    html: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;color:#10262b;background:white;font:16px/1.45 Arial,sans-serif"><main style="max-width:560px;margin:auto;padding:20px;overflow-wrap:anywhere"><h1 style="font-size:22px">${escapeText(title)}</h1>${html.join("")}<p>${link(open, "Open in Novi")}</p><p style="color:#51666b;font-size:13px">${escapeText(reason)} ${link(stop, "Stop receiving")}</p></main></body></html>`,
  };
}
