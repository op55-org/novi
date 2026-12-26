import type { SessionNeeds } from "@novi/core";
import { NoviError } from "@novi/core/engine";

/** Refuses what a dialect may ask of a session: the family's asks for nothing, and its drivers set nothing it names. */
export function checkSession(session: SessionNeeds, product: string): void {
  const functions = session.functions ?? [];
  const settings = Object.keys(session.settings ?? {});
  if (functions.length > 0 || settings.length > 0) {
    throw new NoviError(
      "unsupported",
      `Novi registers no functions and sends no settings of a dialect's to ${product} (${[...functions, ...settings].join(", ")}).`,
    );
  }
}
