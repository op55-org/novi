import { existsSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { MiddlewareHandler } from "hono";
import { getMimeType } from "hono/utils/mime";
import type { AppEnv } from "./router.ts";

/**
 * The built app's files, each in the form its client likes best of those
 * the build left beside it (`apps/web/precompress.ts`).
 */

/** The compressed forms of a file, smallest first: the content coding, and what its name ends in. */
const FORMS = [
  { coding: "br", ending: ".br" },
  { coding: "gzip", ending: ".gz" },
] as const;

/** The weight each coding of an `Accept-Encoding` has, in lower case: 1 when it names none, 0 for one refused. */
function weights(accept: string): Map<string, number> {
  const read = new Map<string, number>();
  for (const item of accept.toLowerCase().split(",")) {
    const [coding = "", ...parameters] = item.split(";").map((part) => part.trim());
    if (coding === "") continue;
    const weight = parameters.find((parameter) => /^q\s*=/.test(parameter));
    const value = weight === undefined ? "1" : weight.slice(weight.indexOf("=") + 1).trim();
    // A weight that is none is no wish for the coding.
    read.set(coding, /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(value) ? Number(value) : 0);
  }
  return read;
}

/**
 * Which of `codings`, in the order the server likes them, to send someone
 * whose request says `accept` (RFC 9110, 12.5.3): the one they weigh most,
 * whatever case they name it in, `*` standing for each they do not name.
 * Null for the file as it is: when they ask for nothing, like it better,
 * or take none of these. It is sent even to someone who refuses it too,
 * who may still be able to read it, as they could not an error.
 */
export function codingFor<T extends string>(
  accept: string | undefined,
  codings: readonly T[],
): T | null {
  const weighed = weights(accept ?? "");
  let best: T | null = null;
  let most = 0;
  for (const coding of codings) {
    const weight = weighed.get(coding) ?? weighed.get("*") ?? 0;
    if (weight > most) {
      best = coding;
      most = weight;
    }
  }
  return (weighed.get("identity") ?? 0) > most ? null : best;
}

/**
 * Answers with the file of `dist` a request's path names, or goes on when
 * there is none. Every answer of a file that has several forms says that
 * it depends on what the client takes, the file as it is too, so a cache
 * between them never gives one client's form to another.
 */
export function builtFiles(dist: string): MiddlewareHandler<AppEnv> {
  const whole = serveStatic<AppEnv>({ root: dist });
  const formed = new Map(
    FORMS.map(({ coding, ending }) => [
      coding,
      serveStatic<AppEnv>({ root: dist, rewriteRequestPath: (path) => `${path}${ending}` }),
    ]),
  );
  return async (c, next) => {
    const { path } = c.req;
    const codings = FORMS.filter(({ ending }) => existsSync(join(dist, `${path}${ending}`))).map(
      ({ coding }) => coding,
    );
    if (codings.length === 0) return whole(c, next);
    const coding = codingFor(c.req.header("Accept-Encoding"), codings);
    const answer = await ((coding && formed.get(coding)) ?? whole)(c, next);
    if (!(answer instanceof Response)) return answer;
    if (coding) {
      answer.headers.set("Content-Encoding", coding);
      // The type of the file, not of its compressed form.
      answer.headers.set("Content-Type", getMimeType(path) ?? "application/octet-stream");
    }
    answer.headers.append("Vary", "Accept-Encoding");
    return answer;
  };
}
