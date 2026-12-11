import { type NativeSyntax, nativeSyntaxSchema, SQL_LANGUAGE } from "@novi/core";
import {
  type ConnectContext,
  type ConnectContextOptions,
  createConnectContext,
} from "../../src/index.ts";
import registered from "./registered.json" with { type: "json" };

/**
 * The syntax of each language of the engine `id`, by the language's id, as
 * the server registers it (`registered.json`, written by `pnpm fixtures`
 * from the engines' dialects): what the server gives a driver in its
 * connect context.
 */
export function languagesOf(id: string): Record<string, NativeSyntax> {
  const engine = registered.find((each) => each.id === id);
  if (engine === undefined) throw new Error(`The server registers no engine named ${id}.`);
  return Object.fromEntries(
    engine.languages.map((language) => [language.id, nativeSyntaxSchema.parse(language.syntax)]),
  );
}

/** The syntax of the engine `id`'s SQL, or of another of its languages. */
export function syntaxOf(id: string, language: string = SQL_LANGUAGE): NativeSyntax {
  const found = languagesOf(id)[language];
  if (found === undefined) throw new Error(`The engine ${id} has no language ${language}.`);
  return found;
}

/** A connect context for the engine `id` as the server makes one: its languages, and `options`. */
export const contextFor = (id: string, options: ConnectContextOptions = {}): ConnectContext =>
  createConnectContext({ languages: languagesOf(id), ...options });

/**
 * The patterns of the date-and-time types the engine `id`'s dialect
 * classifies (`Dialect.nativeTimes`), as the server registers them.
 */
export function nativeTimesOf(id: string): RegExp[] {
  const engine = registered.find((each) => each.id === id);
  if (engine === undefined) throw new Error(`The server registers no engine named ${id}.`);
  return engine.nativeTimes.map((type) => new RegExp(type.pattern, type.flags));
}
