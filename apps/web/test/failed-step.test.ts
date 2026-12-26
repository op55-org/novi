import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FailedPage, type FoundElements, failureOf } from "../scripts/failed-step.ts";

/**
 * What a walkthrough keeps of the page a step failed on, and says of the
 * failure: never a secret. The page here is this document, read as
 * Playwright reads one; its tree writes a field's value beside its name, on
 * one line and in quotes where YAML needs them, as Playwright's does.
 */

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "novi-failed-step-"));
});
afterEach(() => {
  document.body.innerHTML = "";
  rmSync(folder, { recursive: true, force: true });
});

interface Found extends FoundElements {
  elements: () => Element[];
}

/** This document as a page, and what its pictures covered. */
function page(): FailedPage<Found> & { covered: Element[] } {
  const covered: Element[] = [];
  const found = (elements: () => Element[]): Found => ({
    elements,
    evaluateAll: async (read, given) => read(elements(), given),
    ariaSnapshot: async () =>
      [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")]
        .map((field) => {
          const value = field.value.replace(/\s+/g, " ").trim();
          const written = /[":]/.test(value) ? JSON.stringify(value) : value;
          return `- textbox "${field.getAttribute("aria-label")}": ${written}`;
        })
        .join("\n"),
  });
  return {
    covered,
    locator: (selector) => found(() => [...document.querySelectorAll(selector)]),
    screenshot: async ({ mask }) => {
      covered.push(...mask.flatMap((each) => each.elements()));
    },
  };
}

/** Fails a step on `on`, and returns everything said of it and written. */
async function failed(on: FailedPage<Found>, step: Omit<Parameters<typeof failureOf>[1], "files">) {
  const files = join(folder, "page");
  const failure = await failureOf(on, { ...step, files });
  return { failure, said: failure.message, tree: readFileSync(`${files}.aria.yml`, "utf8") };
}

/** A variable as a step writes it. */
const KEY = `\${NOVI_KEY}`;

/** What Playwright says of a fill that did not end in time. */
const timedOut = (text: string) =>
  new Error(
    `locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('#secret')\n  -   fill("${text}")\n  - element is not enabled`,
  );

describe("a failed step", () => {
  it("says which it was and keeps the page's picture and tree, with no word of what a password field holds", async () => {
    document.body.innerHTML = `<input aria-label="Email" value="ada@example.com"><input id="secret" type="password" aria-label="Password" value="correct horse">`;
    const on = page();
    const { failure, said, tree } = await failed(on, {
      error: timedOut("correct horse"),
      step: "At step 3 of 9 of /sign-in (phone, light): expect-value=#secret::correct horse",
      variables: {},
    });
    expect(said.split("\n")).toEqual([
      "locator.fill: Timeout 30000ms exceeded.",
      "Call log:",
      "  - waiting for locator('#secret')",
      '  -   fill("(hidden)")',
      "  - element is not enabled",
      "At step 3 of 9 of /sign-in (phone, light): expect-value=#secret::(hidden)",
      `The page then: ${join(folder, "page.png")}`,
      `Its roles and names: ${join(folder, "page.aria.yml")}`,
    ]);
    // Nor is the error it came from kept with it, whose words are as they were.
    expect(failure.cause).toBeUndefined();
    expect(tree).toBe('- textbox "Email": ada@example.com\n- textbox "Password": (hidden)\n');
    expect(on.covered).toEqual([document.getElementById("secret")]);
  });

  it("hides what a password field was being given and does not hold", async () => {
    document.body.innerHTML = `<input id="secret" type="password" aria-label="Password" disabled><input id="name" aria-label="Name" disabled>`;
    const step = "At step 1 of 1 of /sign-in (phone, light)";
    const secret = await failed(page(), {
      error: timedOut("correct horse"),
      step,
      fills: { selector: "#secret", text: "correct horse" },
      variables: {},
    });
    expect(secret.said).not.toContain("correct horse");
    // What any other field was given is said: it is what the reader needs.
    const plain = await failed(page(), {
      error: timedOut("Orders by month"),
      step,
      fills: { selector: "#name", text: "Orders by month" },
      variables: {},
    });
    expect(plain.said).toContain('fill("Orders by month")');
  });

  it("says a variable's name for its value, and hides what a step is given as a secret", async () => {
    document.body.innerHTML = `<input id="name" aria-label="Key" value="novi_4f9c">`;
    const { said, tree } = await failed(page(), {
      error: new Error('#name holds "novi_4f9c", not "battery staple".'),
      step: `At step 2 of 4 of /account (desktop, dark): expect-value=#name::${KEY}`,
      secrets: ["battery staple"],
      variables: { NOVI_KEY: "novi_4f9c" },
    });
    expect(said).toContain(`#name holds "${KEY}", not "(hidden)".`);
    expect(said).toContain(`expect-value=#name::${KEY}`);
    expect(tree).toBe(`- textbox "Key": ${KEY}\n`);
  });

  it("hides a password its button shows, and a secret of several lines however it is written", async () => {
    document.body.innerHTML = `<input aria-label="Password" autocomplete="current-password" value="shown horse"><textarea aria-label="Private key" autocomplete="off"></textarea>`;
    const key = 'BEGIN: "one"\nline two';
    (document.querySelector("textarea") as HTMLTextAreaElement).value = key;
    const on = page();
    const { said, tree } = await failed(on, {
      error: new Error(`Held ${key} and ${JSON.stringify(key)}.`),
      step: "At step 1 of 1 of /admin (desktop, light)",
      variables: {},
    });
    expect(said).toContain('Held (hidden) and "(hidden)".');
    expect(tree).toBe('- textbox "Password": (hidden)\n- textbox "Private key": "(hidden)"\n');
    expect(on.covered).toHaveLength(2);
  });

  it("hides a token and a link the app made and shows to be copied, in what it says, writes, and pictures", async () => {
    document.body.innerHTML = `<input aria-label="Token" readonly value="novi_made_once"><input aria-label="Invitation link" readonly value="http://localhost/invitation#t0k3n"><input aria-label="Name" value="Nightly report">`;
    const on = page();
    const { said, tree } = await failed(on, {
      error: new Error(
        'Expected "Copied", with "novi_made_once" and http://localhost/invitation#t0k3n.',
      ),
      step: "At step 5 of 9 of /account (desktop, light): expect=text=Copied",
      variables: {},
    });
    expect(said).toContain('Expected "Copied", with "(hidden)" and (hidden).');
    expect(tree).toBe(
      '- textbox "Token": (hidden)\n- textbox "Invitation link": "(hidden)"\n- textbox "Name": Nightly report\n',
    );
    expect(on.covered).toHaveLength(2);
  });

  it("hides what was being typed, and keeps no tree, where the page can say nothing more", async () => {
    const gone = () => Promise.reject(new Error("Target page has been closed\nat page.ts"));
    const closed: FailedPage<Found> = {
      locator: () => ({ elements: () => [], evaluateAll: gone, ariaSnapshot: gone }),
      screenshot: gone,
    };
    const failure = await failureOf(closed, {
      error: timedOut("correct horse"),
      step: "At step 1 of 1 of /sign-in (phone, light)",
      fills: { selector: "#secret", text: "correct horse" },
      variables: {},
      files: join(folder, "page"),
    });
    expect(failure.message).toContain('fill("(hidden)")');
    expect(failure.message.split("\n").slice(-2)).toEqual([
      "The page then: not kept (Target page has been closed)",
      "Its roles and names: not kept (Target page has been closed)",
    ]);
  });
});
