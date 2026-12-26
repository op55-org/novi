import { describe, expect, it } from "vitest";
import { commandFaults, controlFaults, linkFaults, settingFaults } from "./support/checks.ts";
import { commandsOf } from "./support/shell.ts";

/**
 * That the checks of the documents refuse what they are there to refuse:
 * each is given a document that is right, and the same one with one thing
 * in it wrong.
 */

const block = (script: string) => `# A\n\n\`\`\`sh\n${script}\n\`\`\`\n`;

describe("a link", () => {
  it.each([
    ["a file", "[a](running.md)", "[a](walking.md)"],
    ["a heading of another document", "[a](running.md#backups)", "[a](running.md#backup)"],
    [
      "a heading of a file the site does not publish",
      "[a](../README.md)",
      "[a](../README.md#none)",
    ],
    ["a heading of its own", "[a](#a)", "[a](#b)"],
  ])("to %s that is not there is refused", (_what, right, wrong) => {
    expect(linkFaults("docs/made-up.md", `# A\n\n${right}\n`)).toEqual([]);
    expect(linkFaults("docs/made-up.md", `# A\n\n${wrong}\n`)).toHaveLength(1);
  });
});

describe("a command", () => {
  it.each([
    ["a command of pnpm's", "pnpm docs:build", "pnpm docs:built"],
    ["a package", "pnpm --filter @novi/query test", "pnpm --filter @novi/queries test"],
    ["a program", "docker ps", "novictl ps"],
    ["a program after a pipe", "echo a | sed s/a/b/", "echo a | sedd s/a/b/"],
    ["a program inside another command", 'echo "$(openssl rand 8)"', 'echo "$(openssll rand 8)"'],
    ["a program after a variable of its own", "A=1 curl x", "A=1 curll x"],
    [
      "a program of pnpm exec",
      "pnpm --filter @novi/docs exec vitest run",
      "pnpm --filter @novi/docs exec vitests run",
    ],
    [
      "a program pnpm exec has in another package",
      "pnpm --filter @novi/docs exec rspress build",
      "pnpm --filter @novi/query exec rspress build",
    ],
    [
      "a file given to pnpm exec",
      "pnpm --filter @novi/docs exec vitest run test/checks.test.ts",
      "pnpm --filter @novi/docs exec vitest run test/check.test.ts",
    ],
    [
      "a program of pnpm exec in every package",
      "pnpm -r exec vitest run",
      "pnpm -r exec no-such-program",
    ],
    [
      "a program that only some packages have",
      "pnpm -r exec vitest run",
      "pnpm --recursive exec rspress build",
    ],
    ["a command no package has", "pnpm -r typecheck", "pnpm -r typechecks"],
    ["a script", "node scripts/docs-reference.mjs", "node scripts/docs-references.mjs"],
  ])("with %s that does not exist is refused", (_what, right, wrong) => {
    expect(commandFaults(block(right))).toEqual([]);
    expect(commandFaults(block(wrong))).toHaveLength(1);
  });

  it("is held in a sentence too, where it is the repository's own", () => {
    expect(commandFaults("# A\n\nRun `pnpm docs:build`, or `made-up it`.\n")).toEqual([]);
    expect(commandFaults("# A\n\nRun `pnpm docs:built`.\n")).toEqual([
      "line 3: pnpm docs:built (no command docs:built)",
    ]);
  });

  it("is not looked for in a block of another language, or in a comment", () => {
    expect(
      commandFaults("# A\n\n```sql\nnovictl\n```\n\n   ```sh\n   # novictl\n   ```\n"),
    ).toEqual([]);
  });

  it("may be a function the block defines", () => {
    expect(commandFaults(block("api() {\n  curl x\n}\napi y"))).toEqual([]);
    expect(commandFaults(block("api y"))).toHaveLength(1);
  });

  it("is read as a shell reads it", () => {
    expect(
      commandsOf(
        "if [ -t 0 ]; then stty echo; fi # not | this\ncurl -d 'a | b' \\\n  \"$(id -u; true)\" >x 2>&1 && done_it",
      ),
    ).toEqual([
      ["[", "-t", "0", "]"],
      ["stty", "echo"],
      ["id", "-u"],
      ["true"],
      ["curl", "-d", "a | b", "", ">x", "2>&1"],
      ["done_it"],
    ]);
  });
});

describe("a setting", () => {
  const guide = "docs/guide/made-up.md";
  it.each([
    ["the server's own", guide, "NOVI_SITE_URL"],
    ["one of what starts it", guide, "NOVI_PUBLISH"],
    ["a test's, in a document of the repository", "docs/made-up.md", "NOVI_TEST_POSTGRES_URL"],
    ["the site's build's", "docs/made-up.md", "NOVI_DOCS_BASE"],
  ])("may be %s", (_what, file, name) => {
    expect(settingFaults(file, `Set \`${name}\`.`)).toEqual([]);
  });
  it.each([
    ["no one reads", "docs/made-up.md", "NOVI_SITE_URI"],
    ["only a test has", "docs/made-up.md", "NOVI_HOST_CANARY"],
    ["a test asks its machine for, in the guide", guide, "NOVI_TEST_POSTGRES_URL"],
    ["the site's build reads, in the guide", guide, "NOVI_DOCS_BASE"],
  ])("%s is refused", (_what, file, name) => {
    expect(settingFaults(file, `Set \`${name}\`.`)).toEqual([name]);
  });
});

describe("a control", () => {
  const say = (name: string) => `Open it, then choose **${name}**. **This is a sentence.**\n`;
  it("is one of the screens the page is about, or stands around every screen", () => {
    expect(controlFaults(say("Replace rows"), ["uploads"])).toEqual([]);
    expect(controlFaults(say("Admin → Data sources"), [])).toEqual([]);
  });
  it("that the app has nowhere is refused", () => {
    expect(controlFaults(say("Replace the rows"), ["uploads"])).toEqual([
      "Replace the rows (not in the app)",
    ]);
  });
  it("that only another screen has is refused", () => {
    expect(controlFaults(say("Replace rows"), ["account"])).toEqual(["Replace rows (in uploads)"]);
    expect(controlFaults(say("Admin → Replace rows"), ["account"])).toHaveLength(1);
  });
});
