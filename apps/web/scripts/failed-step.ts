import { writeFileSync } from "node:fs";

/** How long each thing kept of a page whose step failed may take, in milliseconds. */
const KEEP_TIMEOUT = 10_000;

/**
 * The fields whose value may be a secret: a password's, though shown by its
 * own button; a secret of several lines, which the app writes in a box a
 * browser is told not to remember; and what the app made and shows only to
 * be copied, in a field nobody types in: a token, the link of an
 * invitation, a new password's, a public one's.
 */
export const SECRET_FIELDS =
  'input[type="password"], input[autocomplete$="password"], textarea[autocomplete="off"], input[readonly], textarea[readonly]';

/** What is asked of the elements a selector finds, as Playwright's `Locator` has it. */
export interface FoundElements {
  ariaSnapshot(options: { timeout: number }): Promise<string>;
  evaluateAll<Answer, Given>(
    read: (elements: Element[], given: Given) => Answer,
    given: Given,
  ): Promise<Answer>;
}

/** What is asked of the page, as Playwright's `Page` has it. */
export interface FailedPage<Found extends FoundElements = FoundElements> {
  locator(selector: string): Found;
  screenshot(options: { path: string; timeout: number; mask: Found[] }): Promise<unknown>;
}

export interface FailedStep {
  /** What the step threw. */
  error: unknown;
  /** Which step it is, in words, as it was written: before variables are filled in. */
  step: string;
  /** Where the step puts text, and the text, where it does. */
  fills?: { selector: string; text: string } | undefined;
  /** What the step is given that is a secret wherever it goes. */
  secrets?: readonly string[] | undefined;
  /** The variables the route's steps are given, any of which may be a secret, by name. */
  variables: Readonly<Record<string, string>>;
  /** The path of what is kept, to which each file adds its ending. */
  files: string;
}

/**
 * Keeps what the page is as a step fails, a picture of the window and the
 * roles and names on it, at `files` with an ending each; resolves with the
 * failure to end with, which says the step and names both. Nothing it writes
 * or says holds what a secret field held or was being given: that is said as
 * `(hidden)`, a variable's value as the variable, and the picture covers the
 * fields.
 */
export async function failureOf<Found extends FoundElements>(
  page: FailedPage<Found>,
  { error, step, fills, secrets: given = [], variables, files }: FailedStep,
): Promise<Error> {
  /** What is said in place of each secret. */
  const secrets = new Map<string, string>();
  for (const [name, value] of Object.entries(variables)) secrets.set(value, `\${${name}}`);
  const hidden = (values: readonly string[]) => {
    for (const value of values) if (!secrets.has(value)) secrets.set(value, "(hidden)");
  };
  hidden(given);
  const learnSecrets = async () => {
    hidden(
      await inTime(
        page
          .locator(SECRET_FIELDS)
          .evaluateAll(
            (fields) => fields.map((field) => ("value" in field ? String(field.value) : "")),
            null,
          ),
      ),
    );
  };
  const hide = (text: string) => {
    let said = text;
    // The longest first, so a secret that holds another is hidden whole.
    for (const [secret, instead] of [...secrets].sort(([a], [b]) => b.length - a.length)) {
      for (const written of formsOf(secret)) said = said.replaceAll(written, () => instead);
    }
    return said;
  };
  // A field that cannot be asked what it is may be a secret one.
  const secretly =
    fills !== undefined &&
    (await inTime(
      page
        .locator(fills.selector)
        .evaluateAll((found, fields) => found[0]?.matches(fields) ?? true, SECRET_FIELDS),
    ).catch(() => true));
  if (secretly) hidden([fills.text]);
  await learnSecrets().catch(() => undefined);

  const kept: string[] = [];
  const keep = async (what: string, path: string, write: (path: string) => Promise<void>) => {
    try {
      await write(path);
      kept.push(`${what}: ${path}`);
    } catch (fault) {
      kept.push(`${what}: not kept (${messageOf(fault).split("\n")[0]})`);
    }
  };
  await keep("The page then", `${files}.png`, async (path) => {
    await page.screenshot({ path, timeout: KEEP_TIMEOUT, mask: [page.locator(SECRET_FIELDS)] });
  });
  await keep("Its roles and names", `${files}.aria.yml`, async (path) => {
    const tree = await page.locator("body").ariaSnapshot({ timeout: KEEP_TIMEOUT });
    // Asked again: the page may have been given more since. Not kept where it cannot say.
    await learnSecrets();
    writeFileSync(path, `${hide(tree)}\n`);
  });
  // Without the error itself as its cause, whose words are not hidden.
  return new Error([messageOf(error).trimEnd(), step, ...kept].map(hide).join("\n"));
}

/** What the page answers, given up where it does not: a page whose script never ends answers nothing. */
function inTime<Answer>(answer: Promise<Answer>): Promise<Answer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The page did not answer.")), KEEP_TIMEOUT);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How `secret` is written in an error or a page's tree: as it is, on one line, or in quotes. */
function formsOf(secret: string): Set<string> {
  const forms = [secret, secret.replace(/\s+/g, " ").trim()];
  return new Set(
    [...forms, ...forms.map((form) => JSON.stringify(form).slice(1, -1))].filter(
      (form) => form !== "",
    ),
  );
}
