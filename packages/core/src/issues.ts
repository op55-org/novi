/**
 * What is wrong with a request, as a refusal lists it: each place by its
 * path, with what is wrong there. What was sent decides how many places
 * there are and how long each path and message is (a key can be as long as
 * the body allows, and a schema's words can name it), so each is bounded:
 * a refusal is never much larger than a page, whatever it refuses.
 */

/** One place, as an answer's `details.issues` holds it: the keys that lead to it joined by `.`. */
export type Issue = { path: string; message: string };

/** The most places listed: they are shown beside fields, and one is enough to refuse. */
export const ISSUES_LISTED = 20;

/** The most characters shown of one path, and of one message, before what says it was cut. */
export const ISSUE_TEXT_MOST = 1_000;

/** The parts joined by `.`, cut after `ISSUE_TEXT_MOST` characters, never inside one, saying so. */
function bounded(parts: readonly string[]): string {
  const length = parts.reduce((sum, part) => sum + part.length, 0) + Math.max(0, parts.length - 1);
  if (length <= ISSUE_TEXT_MOST) return parts.join(".");
  let shown = "";
  for (const [index, part] of parts.entries()) {
    if (index > 0) shown += ".";
    shown += part.slice(0, ISSUE_TEXT_MOST - shown.length);
    if (shown.length >= ISSUE_TEXT_MOST) break;
  }
  // Half of a pair at the cut would be a character nobody sent.
  return `${shown.replace(/\p{Cs}$/u, "")}… (cut, ${length.toLocaleString("en-US")} characters in full)`;
}

/**
 * The first `ISSUES_LISTED` of `problems` as a refusal lists them. `within`
 * is the part of the request their paths are in, when they do not say it;
 * `whole` names what has no path of its own.
 */
export function listedIssues(
  problems: readonly { path: readonly PropertyKey[]; message: string }[],
  { within, whole = "" }: { within?: string | undefined; whole?: string } = {},
): Issue[] {
  return problems.slice(0, ISSUES_LISTED).map((problem) => ({
    path:
      bounded([...(within === undefined ? [] : [within]), ...problem.path.map(String)]) || whole,
    message: bounded([problem.message]),
  }));
}
