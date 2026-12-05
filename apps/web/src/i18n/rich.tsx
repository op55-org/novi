import { Fragment, type ReactNode } from "react";
import { t } from "./index.ts";

/**
 * Translates a message whose values are elements (a name in bold, a link),
 * so the whole sentence is translated as one: never split a sentence into
 * pieces around an element.
 *
 * ```tsx
 * tRich("You were invited as {email}.", { email: <strong>{email}</strong> })
 * ```
 */
export function tRich(source: string, values: Readonly<Record<string, ReactNode>>): ReactNode {
  // Translate with the placeholders left in, then put the elements in their places.
  const text = t(source);
  const parts = text.split(/(\{[A-Za-z_][A-Za-z0-9_]*\})/);
  return parts.map((part, index) => {
    const name = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(part)?.[1];
    const value = name === undefined ? undefined : values[name];
    return <Fragment key={index}>{value === undefined ? part : value}</Fragment>;
  });
}
