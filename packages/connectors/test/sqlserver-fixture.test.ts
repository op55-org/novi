import { afterEach, expect, it } from "vitest";
import { startServer } from "./engines/sqlserver.ts";
import { randomPassword, readAddress, SqlServerAdmin } from "./support/sqlserver-admin.ts";
import { closeOpened, onStandIn, opened } from "./support/sqlserver-source.ts";
import { startSqlServer } from "./support/sqlserver-standin.ts";
import type { TdsAsked } from "./support/tds-standin.ts";

/**
 * What the live suite makes on the server somebody names for it, held on a
 * stand-in before it meets one: a sign-in nobody can guess, and everything
 * removed whatever failed.
 */

afterEach(closeOpened);

/** A stand-in that refuses the statements `refuses` says, and the address of one who may make things there. */
async function server(refuses: (text: string) => boolean = () => false) {
  const standIn = await startSqlServer({
    answers: ({ text }) => {
      if (refuses(text)) return { error: { number: 3701, message: "Refused by the test." } };
      return text.includes("EngineEdition")
        ? { columns: [{ name: "", type: "int" }], rows: [[3]] }
        : {};
    },
  });
  opened.push(() => standIn.stop());
  return { standIn, address: `mssql://owner:secret@127.0.0.1:${standIn.port}/shop?trust=1` };
}

/** What `pattern` finds in each statement that was sent: its group, where it has one. */
const sent = (asked: readonly TdsAsked[], pattern: RegExp): string[] =>
  asked
    .filter(({ kind }) => kind === "statement")
    .flatMap(({ text }) => {
      const found = pattern.exec(text);
      return found === null ? [] : [found[1] ?? found[0]];
    });

onStandIn("the live suite's things on a server", () => {
  it.each([
    ["", "verify"],
    ["?trust=1", "require"],
    ["?trust=0", "verify"],
    ["?trust", "verify"],
    ["?trust=true", "verify"],
    ["?trust=11", "verify"],
  ])(
    "checks the server's certificate unless its address ends with exactly ?trust=1: %j",
    (query, tls) => {
      expect(readAddress(`mssql://a:b%40c@db.example.com/sales${query}`)).toEqual({
        host: "db.example.com",
        port: 1433,
        database: "sales",
        user: "a",
        password: "b@c",
        tls,
      });
    },
  );

  it("are made over a connection that says it writes, by a password no two runs share", async () => {
    const { standIn, address } = await server();
    await (await startServer(address)).stop();
    await (await startServer(address)).stop();
    expect(standIn.logins.map(({ readOnly }) => readOnly)).toEqual([false, false]);
    const passwords = sent(standIn.asked, /(?<=WITH PASSWORD = ')[^']+/);
    expect(new Set(passwords).size).toBe(2);
    for (const password of [...passwords, randomPassword()]) {
      expect(password).toMatch(/^Aa1-[\w-]{32}$/);
      expect(password).not.toContain(String(process.pid));
    }
  });

  it("are all removed where one could not be made", async () => {
    const { standIn, address } = await server((text) => /^CREATE TABLE \S+\.orders/.test(text));
    await expect(startServer(address)).rejects.toThrow(/Refused by the test/);
    const made = sent(standIn.asked, /^CREATE \w+ (\S+)/);
    expect(made).toHaveLength(5);
    // The last first, and what failed too: it may have been made and its answer lost.
    expect(sent(standIn.asked, /(?:^|IS NOT NULL )DROP \w+ (?:IF EXISTS )?(\S+)$/)).toEqual(
      made.reverse(),
    );
  });

  it("are each removed whatever became of the others, tried twice, and said where they are left", async () => {
    const { standIn, address } = await server((text) => text === "DROP b");
    const admin = new SqlServerAdmin(readAddress(address));
    for (const name of ["a", "b", "c"]) await admin.make(`CREATE ${name}`, `DROP ${name}`);
    await expect(admin.close(10)).rejects.toThrow(
      "Still on the server, to be removed with: DROP b",
    );
    expect(sent(standIn.asked, /^(?:CREATE|DROP) \w$/)).toEqual([
      ...["CREATE a", "CREATE b", "CREATE c"],
      ...["DROP c", "DROP b", "DROP a", "DROP b"],
    ]);
  });
});
