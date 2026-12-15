/** One parse supplies both the address to follow and the destination shown beside its label. */
export function linkDestination(url: string) {
  try {
    const target = new URL(url);
    if (target.protocol === "mailto:") {
      const host = target.pathname
        .split(",")
        .map((address) => address.split("@").at(-1))
        .join(", ");
      return { href: target.href, host };
    }
    if (target.protocol === "https:" || target.protocol === "http:")
      return { href: target.href, host: target.host };
  } catch {
    return null;
  }
  return null;
}
