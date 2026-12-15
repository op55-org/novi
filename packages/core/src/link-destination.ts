/** The destination beside a dashboard link label, without user information or query text. */
export function linkDestination(url: string) {
  try {
    const target = new URL(url);
    if (target.protocol === "mailto:") return target.pathname.split("@").at(-1) ?? "";
    return target.protocol === "https:" || target.protocol === "http:" ? target.host : "";
  } catch {
    return "";
  }
}
