/**
 * Text as XML and HTML hold it. Apart from what draws, so that who only
 * writes text, as a message to a person does, does not load Herceg with it.
 */

/**
 * Text as SVG text content or an attribute's value: markup escaped, and
 * the characters XML does not allow left out, so no text from a person or
 * a database can make a picture's markup, or break it.
 */
export function xmlText(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters XML refuses.
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );
}

/** XML-safe text for a label or a quoted attribute. */
export function escapeText(text: string) {
  return xmlText(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
