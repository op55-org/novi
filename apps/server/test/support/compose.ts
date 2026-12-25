import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseYaml, type Yaml } from "./yaml.ts";

const COMPOSE = fileURLToPath(new URL("../../../../deploy/compose.yaml", import.meta.url));

/** What `deploy/compose.yaml` holds, its variables not filled in (`interpolate`). */
export const composeFile = (): Yaml => parseYaml(readFileSync(COMPOSE, "utf8"));

/** `text` with its variables filled in from `env`, as Compose fills them in. */
export function interpolate(text: string, env: Record<string, string>): string {
  const start = text.indexOf("${");
  if (start < 0) return text;
  let depth = 0;
  let end = start + 1;
  for (; end < text.length; end++) {
    if (text[end] === "{") depth++;
    else if (text[end] === "}" && --depth === 0) break;
  }
  const inner = /^([A-Z0-9_]+)(?::([-?])(.*))?$/.exec(text.slice(start + 2, end));
  if (!inner) throw new Error(`Not a form this test reads: ${text}`);
  const [, name = "", how, rest = ""] = inner;
  let value = env[name] ?? "";
  if (value === "" && how === "?") throw new Error(rest);
  if (value === "" && how === "-") value = interpolate(rest, env);
  return text.slice(0, start) + value + interpolate(text.slice(end + 1), env);
}

/** The volume the compose file gives the server's container, and the folder it is at there. */
export function serverVolume(env: Record<string, string> = {}): { volume: string; folder: string } {
  let held: Yaml | undefined = composeFile();
  for (const key of ["services", "novi", "volumes", "0"]) {
    held =
      typeof held === "object" && held !== null ? (held as Record<string, Yaml>)[key] : undefined;
  }
  if (typeof held !== "string") throw new Error("The compose file gives the server no volume.");
  const [volume = "", folder = ""] = interpolate(held, env).split(":");
  return { volume, folder };
}
