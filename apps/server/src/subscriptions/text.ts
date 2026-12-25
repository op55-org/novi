import { linkDestination } from "@novi/core";
import type { Report } from "./message.ts";

/** Single-line by default. Preserve intentional breaks in prose, never a raw carriage return. */
export function messageText(value: string, multiline = false) {
  return (
    value
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal controls, DEL and C1 from message text.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
      .replace(/\r\n?|[\n\u2028\u2029]/g, multiline ? "\n" : " ")
  );
}

/** Whether two names read the same in a message. */
export const sameLine = (a: string, b: string) => messageText(a).trim() === messageText(b).trim();

/** Apply the same rules before any channel sees a report. Attachments retain their original bytes. */
export function messageContent(report: Report): Report {
  const line = (value: string) => messageText(value);
  return {
    name: line(report.name),
    title: line(report.title),
    owner: line(report.owner),
    open: line(report.open),
    parts: report.parts.map((part) => {
      switch (part.kind) {
        case "text":
        case "heading":
          return { ...part, text: messageText(part.text, part.kind === "text") };
        case "table":
          return {
            ...part,
            ...(part.title ? { title: line(part.title) } : {}),
            ...(part.description ? { description: messageText(part.description, true) } : {}),
            lines: part.lines.map((row) => row.map(line)),
            notes: part.notes.map(line),
          };
        case "picture":
          return {
            ...part,
            title: line(part.title),
            description: messageText(part.description, true),
            summary: messageText(part.summary, true),
          };
        case "link": {
          const target = linkDestination(part.url);
          if (!target) return { kind: "text", text: line(part.label) };
          return {
            kind: "link",
            url: target.href,
            label: part.label === part.url ? target.href : line(part.label),
          };
        }
        case "csv":
        case "omitted":
          return part;
      }
      return part satisfies never;
    }),
  };
}
