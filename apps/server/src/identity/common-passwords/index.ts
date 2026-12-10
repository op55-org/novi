import { readFileSync } from "node:fs";
import { NoviError } from "@novi/core";

/**
 * The most used passwords (`passwords.txt`, `README.md` says whence), read
 * once, when first asked: shipped with the server as data, so checking one
 * asks nothing of the network.
 */
let common: ReadonlySet<string> | null = null;

function commonPasswords(): ReadonlySet<string> {
  common ??= new Set(
    readFileSync(new URL("./passwords.txt", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => line !== ""),
  );
  return common;
}

/** What a person is told of a password among the most used. */
export const COMMON_PASSWORD =
  "This password is one of the most used, so it is among the first anyone would try.";

/**
 * Whether `password` is among the most used, compared as it is hashed:
 * normalized to NFC, and otherwise exactly.
 */
export function isCommonPassword(password: string): boolean {
  return commonPasswords().has(password.normalize("NFC"));
}

/**
 * Refuses a password being set (at setup, from a link, or in a change)
 * that is among the most used, as an error of the body's field `field`.
 * Passwords already set are not checked when someone signs in with them.
 */
export function assertUncommonPassword(password: string, field: string): void {
  if (!isCommonPassword(password)) return;
  throw new NoviError("invalid-request", COMMON_PASSWORD, {
    details: { issues: [{ path: `body.${field}`, message: COMMON_PASSWORD }] },
  });
}
