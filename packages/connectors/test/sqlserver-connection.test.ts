import dgram from "node:dgram";
import dns from "node:dns";
import { Socket } from "node:net";
import type { FormValue, NoviError } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConnectContext, type StopOutcome, sqlserverDriver } from "../src/index.ts";
import {
  conformanceAnswers,
  PASSWORD,
  refusals,
  sqlserverContext,
  standInSettings,
} from "./engines/sqlserver.ts";
import { localhostLookup } from "./support/loopback.ts";
import {
  always,
  certificate,
  closeOpened,
  failure,
  onStandIn,
  opened,
  options,
  RUN_ID,
  rowsOf,
  source,
  sourceOn,
  sql,
} from "./support/sqlserver-source.ts";
import { type StandInOptions, startSqlServer } from "./support/sqlserver-standin.ts";
import type { TdsStandIn } from "./support/tds-standin.ts";

/**
 * Where SQL Server's driver connects to and what it gives there, and how
 * what it began ends: a statement stopped, a connection lost, a server that
 * does not answer. All of it on a stand-in that speaks TDS
 * (`tds-standin.ts`).
 */

afterEach(closeOpened);

onStandIn("the network", () => {
  const answers = conformanceAnswers;
  const local = () => sqlserverContext({ lookup: localhostLookup });
  const authority = certificate?.cert ?? "";

  it("is encrypted and the server's name checked, unless the form says otherwise", async () => {
    const { standIn, connection } = await source(
      { answers },
      { host: "localhost", tls: null, caCertificate: authority },
      local(),
    );
    expect(await rowsOf(await connection.run(sql("SELECT 4 AS four"), options()))).toEqual([[4]]);
    expect(standIn.logins[0]).toMatchObject({ encrypted: true, password: PASSWORD });

    const to = (settings: FormValue) => sourceOn(standIn.port, settings, local());
    // An authority Novi does not know.
    const unknown = await failure((await to({ host: "localhost", tls: "verify" })).test());
    expect(unknown.message).toMatch(/not signed by an authority Novi trusts/);
    // A certificate for another name.
    const named = await failure(
      (await to({ host: "127.0.0.1", tls: "verify", caCertificate: authority })).test(),
    );
    expect(named.message).toMatch(/different host name/);
    // Nobody signed in where the server was not known.
    expect(standIn.logins).toHaveLength(1);
    await (await to({ tls: "require" })).test();
    expect(standIn.logins[1]).toMatchObject({ encrypted: true });
  });

  it("never carries the password in the clear: not by a choice, and not to a server that cannot encrypt", async () => {
    const without = await source({ tls: null });
    const refused = await failure(without.connection.test());
    expect(refused.message).toMatch(/does not accept encrypted connections/);
    expect(without.standIn.logins).toEqual([]);

    await expect(
      sqlserverDriver().connect(standInSettings(without.standIn.port, { tls: "disable" }), local()),
    ).rejects.toThrow(/must be one of: verify, require/);
  });

  it("is reached only through sockets whose host Novi checked", async () => {
    const second = await startSqlServer({ answers, refuses: refusals });
    opened.push(() => second.stop());
    const context = sqlserverContext({
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    /** The addresses checked and not yet connected to: each check lets one connection through. */
    const checked: string[] = [];
    const watched: ConnectContext = {
      ...context,
      syntax: (language) => context.syntax(language),
      resolveHost: async (host, port, how) => {
        const found = await context.resolveHost(host, port, how);
        checked.push(`${found.address}:${port}`);
        return found;
      },
    };
    const others: string[] = [];
    const connect = Socket.prototype.connect;
    let connections = 0;
    Socket.prototype.connect = function (this: Socket, ...args: unknown[]): Socket {
      const target = `${String(args[1])}:${String(args[0])}`;
      const index = checked.indexOf(target);
      if (index < 0) {
        others.push(JSON.stringify(args).slice(0, 200));
        throw new Error("A connection was opened past Novi's own socket.");
      }
      checked.splice(index, 1);
      connections++;
      return (connect as (...given: unknown[]) => Socket).apply(this, args);
    } as typeof connect;
    const packets = vi.spyOn(dgram, "createSocket");
    const names = vi.spyOn(dns, "lookup");
    try {
      const { standIn, connection } = await source(
        { sendsOnTo: { host: "second.db.test", port: second.port } },
        { host: "first.db.test" },
        watched,
      );
      // Nothing is connected to yet; the stand-in asked for its own address as it started.
      expect(connections).toBe(0);
      names.mockClear();
      await connection.test();
      expect(await rowsOf(await connection.run(sql("SELECT 4 AS four"), options()))).toEqual([[4]]);
      // Signed in again after the server went away, and stopped while it works.
      second.drop();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const slow = conformanceSlow();
      const error = await failure(connection.run(sql(slow), options({ timeoutMs: 200 })));
      expect(error.code).toBe("query-timeout");
      expect([standIn.logins.length, second.logins.length]).toEqual([2, 2]);
    } finally {
      Socket.prototype.connect = connect;
    }
    expect(others).toEqual([]);
    expect(checked).toEqual([]);
    // The first server, and the one it sends on to, twice.
    expect(connections).toBe(4);
    expect(packets).not.toHaveBeenCalled();
    expect(names).not.toHaveBeenCalled();
  });
});

/** The suite's slow statement, as the stand-in knows it. */
function conformanceSlow(): string {
  const places = Array.from({ length: 10 }, (_, place) => place);
  return `SELECT COUNT_BIG(*) AS n FROM ${places.map((place) => `digits AS d${place}`).join(" CROSS JOIN ")} WHERE ${places.map((place) => `d${place}.d`).join(" + ")} = 95`;
}

onStandIn("a server that sends Novi on to another", () => {
  /** Every name is this machine. */
  const lookup = async () => [{ address: "127.0.0.1", family: 4 }];
  const anywhere = () => sqlserverContext({ lookup });

  async function started(extra: StandInOptions = {}): Promise<TdsStandIn> {
    const standIn = await startSqlServer({
      answers: conformanceAnswers,
      refuses: refusals,
      ...extra,
    });
    opened.push(() => standIn.stop());
    return standIn;
  }

  /** A source at `from` whose server sends it on to `to`, and what became of testing it. */
  async function sentOn(
    from: string,
    to: string,
    settings: FormValue = {},
    context: ConnectContext = anywhere(),
  ) {
    const second = await started();
    const first = await started({ sendsOnTo: { host: to, port: second.port } });
    const connection = await sourceOn(first.port, { host: from, ...settings }, context);
    const refused = await connection.test().then(
      () => null,
      (error: unknown) => error,
    );
    return { refused, logins: [first.logins.length, second.logins.length] };
  }

  it.each<[string, string, FormValue]>([
    // Its own host, on another port.
    ["first.test", "first.test", {}],
    ["first.test", "FIRST.test.", {}],
    ["127.0.0.1", "127.0.0.1", {}],
    // Under the domain it is in.
    ["sales.db.test", "replica.db.test", {}],
    ["sales.db.test", "abc12.worker.db.test", {}],
    ["db.example.com", "node.example.com", {}],
    // One the source names, as `NOVI_ALLOWED_HOSTS` would.
    ["first.test", "second.test", { routedHosts: "other.test\nsecond.test" }],
    ["first.test", "other.test", { routedHosts: ".other.test" }],
    ["first.test", "node.other.test", { routedHosts: "third.test, .other.test" }],
    ["first.test", "node.other.test", { routedHosts: "*.other.test" }],
    ["first.test", "127.0.0.1", { routedHosts: "127.0.0.1" }],
    ["first.test", "127.0.0.1", { routedHosts: "127.0.0.0/8" }],
  ])("signs in from %s at %s, with %j", async (from, to, settings) => {
    expect(await sentOn(from, to, settings)).toEqual({ refused: null, logins: [1, 1] });
  });

  it.each<[string, string, FormValue]>([
    ["first.test", "second.test", {}],
    ["first.test", "second.test", { routedHosts: "other.test" }],
    ["sales.db.test", "db.test", {}],
    ["sales.db.test", "sales.otherdb.test", {}],
    ["sales.db.test", "127.0.0.1", {}],
    ["127.0.0.1", "second.test", {}],
    // One label is no domain of anyone's, and a host is not the domain of what is under it.
    ["example.com", "other.com", {}],
    ["first.test", "replica.first.test", {}],
    // What the source names, and no more.
    ["first.test", "node.second.test", { routedHosts: "second.test" }],
    ["first.test", "other.test", { routedHosts: "*.other.test" }],
    ["first.test", "node.another.test", { routedHosts: ".other.test" }],
    ["first.test", "127.0.0.1", { routedHosts: "10.0.0.0/8" }],
    // A network names the hosts the server gives by their address: this one's is in it.
    ["first.test", "second.test", { routedHosts: "127.0.0.0/8" }],
  ])("does not sign in from %s at %s, with %j", async (from, to, settings) => {
    const { refused, logins } = await sentOn(from, to, settings);
    expect(logins).toEqual([1, 0]);
    expect(refused).toMatchObject({ code: "forbidden" });
    const { message } = refused as Error;
    expect(message).toContain(`“${to}”`);
    expect(message).toContain("“Hosts this server may send the connection on to”");
  });

  it("holds the operator's rules for hosts to that one too", async () => {
    const context = sqlserverContext({ lookup, allowedHosts: ["sales.db.test"] });
    const { refused, logins } = await sentOn("sales.db.test", "replica.db.test", {}, context);
    expect(logins).toEqual([1, 0]);
    expect(refused).toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/replica\.db\.test.*NOVI_ALLOWED_HOSTS/s),
    });
  });

  describe("whose name for it holds the source's password", () => {
    /** What a person, a log, or the application database could be given of an error. */
    const all = (error: NoviError) =>
      [error.message, error.stack, JSON.stringify(error.toBody()), String(error.cause)].join("\n");

    /** What is said of a source at `sales.db.test` whose server sends it on to `host`, tested and listed. */
    async function told(
      host: string,
      port: number,
      settings: FormValue = {},
      context: ConnectContext = anywhere(),
    ): Promise<NoviError> {
      const first = await started({ sendsOnTo: { host, port } });
      const connection = await sourceOn(
        first.port,
        { host: "sales.db.test", ...settings },
        context,
      );
      const tested = await failure(connection.test());
      const listed = await failure(
        (async () => {
          for await (const _ of connection.introspect()) throw new Error("It listed a table.");
        })(),
      );
      expect(first.logins).toHaveLength(2);
      expect(listed.message).toBe(tested.message);
      for (const error of [tested, listed]) {
        // Nor its beginning, where a name is cut.
        expect(all(error)).not.toContain(PASSWORD.slice(0, 6));
      }
      return tested;
    }

    it.each([
      [`${PASSWORD}.test`, "“[hidden].test”"],
      [`${"a".repeat(245)}${PASSWORD}`, "a[hidden]”"],
      [`${"a".repeat(250)}${PASSWORD}`, "a[hi”"],
    ])("does not say it where the source refuses %s", async (host, shown) => {
      const second = await started();
      const error = await told(host, second.port);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain(shown);
      expect(second.logins).toHaveLength(0);
    });

    it("does not say it where the operator's rules refuse it, or no name leads there", async () => {
      const second = await started();
      const host = `${PASSWORD}.db.test`;
      const refused = await told(
        host,
        second.port,
        {},
        sqlserverContext({ lookup, allowedHosts: ["sales.db.test"] }),
      );
      expect(refused).toMatchObject({
        code: "forbidden",
        message: expect.stringMatching(/"\[hidden\]\.db\.test".*NOVI_ALLOWED_HOSTS/s),
      });
      const unknown = async (name: string) => {
        if (name !== "sales.db.test") throw new Error(`getaddrinfo ENOTFOUND ${name}`);
        return lookup();
      };
      const lost = await told(host, second.port, {}, sqlserverContext({ lookup: unknown }));
      expect(lost.message).toContain('could not find the host "[hidden].db.test"');
      expect(second.logins).toHaveLength(0);
    });

    it("does not say it where nothing answers there, or its certificate is another's", async () => {
      const second = await started();
      const { port } = second;
      const verified = { tls: "verify", caCertificate: certificate?.cert ?? "" };
      // Its own certificate is checked first, so it is at the name every stand-in's is for.
      const secure = await told(`${PASSWORD}.test`, port, {
        ...verified,
        host: "localhost",
        routedHosts: ".test",
      });
      expect(secure.message).toContain(`could not sign in at [hidden].test:${port}`);
      expect(second.logins).toHaveLength(0);
      await second.stop();
      const silent = await told(`${PASSWORD}.db.test`, port);
      expect(silent.message).toContain(
        `Nothing accepted the connection at [hidden].db.test:${port}`,
      );
    });
  });

  it("goes on once", async () => {
    const third = await started();
    const second = await started({ sendsOnTo: { host: "c.db.test", port: third.port } });
    const first = await started({ sendsOnTo: { host: "b.db.test", port: second.port } });
    const connection = await sourceOn(first.port, { host: "a.db.test" }, anywhere());
    const error = await failure(connection.test());
    expect(error.code).toBe("forbidden");
    expect(error.message).toMatch(/sent it on again, to “c\.db\.test”/);
    expect([first, second, third].map(({ logins }) => logins.length)).toEqual([1, 1, 0]);
  });

  it("checks the certificate of the server it reached against that server's own name", async () => {
    const second = await started();
    const verified = { host: "localhost", tls: "verify", caCertificate: certificate?.cert ?? "" };
    const to = async (host: string) => {
      const first = await started({ sendsOnTo: { host, port: second.port } });
      return sourceOn(first.port, { ...verified, routedHosts: "other.test" }, anywhere());
    };
    // Every stand-in's certificate is for `localhost`.
    await (await to("localhost")).test();
    expect(second.logins).toHaveLength(1);
    const error = await failure((await to("other.test")).test());
    expect(error.message).toMatch(
      /could not sign in at other\.test:\d+ \(where the server at localhost sent Novi on\)\. The server's certificate is for a different host name/,
    );
    expect(second.logins).toHaveLength(1);
  });

  it("has one limit for the whole of connecting, and says which server did not answer", async () => {
    const limits = { connectLimitMs: 1_000 };
    const second = await started({ loginTakes: 700 });
    const slow = { loginTakes: 700, sendsOnTo: { host: "b.db.test", port: second.port } };
    const first = await started(slow);
    const connection = await sourceOn(first.port, { host: "a.db.test" }, anywhere(), limits);
    const error = await failure(connection.test());
    expect(error.code).toBe("datasource-unavailable");
    expect(error.message).toContain(
      `could not reach b.db.test:${second.port} (where the server at a.db.test sent Novi on)`,
    );
  });
});

onStandIn("a connection that is lost, and a statement that is stopped", () => {
  it("takes a new connection after one the server ended", async () => {
    const { standIn, connection } = await source({ answers: conformanceAnswers });
    expect(await rowsOf(await connection.run(sql("SELECT 1 AS a"), options()))).toEqual([[1]]);
    await vi.waitFor(() => expect(standIn.sessions()[0]?.inTransaction).toBe(false));
    standIn.drop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await rowsOf(await connection.run(sql("SELECT 2 AS a"), options()))).toEqual([[2]]);
    expect(standIn.logins).toHaveLength(2);
  });

  /** A run whose statement works until the connection is lost, and the stops it was left with. */
  async function lostWhileItWorks(timeoutMs: number) {
    const { standIn, connection } = await source({
      answers: (asked) =>
        asked.text === "SELECT 1"
          ? { columns: [{ name: "a", type: "int" }], rows: [[1]], works: 20_000 }
          : conformanceAnswers(asked),
    });
    const stops: Promise<StopOutcome>[] = [];
    const started = Date.now();
    const run = connection.run(
      sql("SELECT 1"),
      options({ timeoutMs, lingering: (stopped) => stops.push(stopped) }),
    );
    await vi.waitFor(() => expect(standIn.sessions()[0]?.running).toBe(`novi-run-${RUN_ID}`));
    standIn.drop();
    return { connection, error: await failure(run), stops, started };
  }

  it("does not know a statement stopped because its connection was lost, and keeps its place as long as it may run", async () => {
    const { connection, error, stops, started } = await lostWhileItWorks(500);
    expect(error.code).toBe("datasource-unavailable");
    expect(error.message).toMatch(/closed unexpectedly/);
    // The source goes on, on a connection of its own.
    expect(await rowsOf(await connection.run(sql("SELECT 2 AS a"), options()))).toEqual([[2]]);
    expect(stops).toHaveLength(1);
    expect(await Promise.all(stops)).toEqual([
      { confirmed: false, reason: expect.stringMatching(/^The connection ended before/) },
    ]);
    // The run's own time, and the engine's margin past it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_400);
  });

  it("does not call a statement stopped whose connection was lost before it was told to stop", async () => {
    const { standIn, connection } = await source({
      answers: always({
        columns: [{ name: "n", type: "int" }],
        rows: Array.from({ length: 200_000 }, (_, index) => [index]),
      }),
    });
    const stops: Promise<StopOutcome>[] = [];
    const handle = await connection.run(
      sql("SELECT 1"),
      options({ timeoutMs: 300, lingering: (stopped) => stops.push(stopped) }),
    );
    standIn.drop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await handle.batches[Symbol.asyncIterator]().return?.();
    expect(await Promise.all(stops)).toEqual([
      { confirmed: false, reason: expect.stringMatching(/^The connection ended before/) },
    ]);
  });

  it("counts a stop the server does not answer until the run's own limit", async () => {
    const { standIn, connection } = await source(
      {
        answers: always({ columns: [{ name: "a", type: "int" }], rows: [[1]], works: 20_000 }),
        ignoresAttention: true,
      },
      {},
      sqlserverContext(),
      { cancelLimitMs: 100 },
    );
    const stops: Promise<StopOutcome>[] = [];
    const started = Date.now();
    const error = await failure(
      connection.run(
        sql("SELECT 1"),
        options({ timeoutMs: 300, lingering: (stopped) => stops.push(stopped) }),
      ),
    );
    expect(error.code).toBe("query-timeout");
    expect(await Promise.all(stops)).toEqual([
      { confirmed: false, reason: expect.stringMatching(/^The connection ended before/) },
    ]);
    expect(standIn.attentions()).toBe(1);
    // The engine's margin past the run's limit.
    expect(Date.now() - started).toBeGreaterThan(300);
  });
});

onStandIn("a server that does not answer", () => {
  const answers = always({ columns: [{ name: "a", type: "int" }], rows: [[1]] });

  it("is given up connecting to in time", async () => {
    const { connection } = await source({ silent: true }, {}, sqlserverContext(), {
      connectLimitMs: 200,
    });
    const error = await failure(connection.test());
    expect(error.code).toBe("datasource-unavailable");
    expect(error.message).toMatch(/could not reach 127\.0\.0\.1/);
  });

  it("is given up testing in time", async () => {
    const { standIn, connection } = await source(
      { neverAnswers: (text) => text.includes("SERVERPROPERTY") },
      {},
      sqlserverContext(),
      { testLimitMs: 200 },
    );
    const error = await failure(connection.test());
    expect(error.code).toBe("query-timeout");
    expect(error.message).toMatch(/accepted the connection and then did not answer in time/);
    // Told to stop; the test is not kept waiting for what the server says to it.
    await expect.poll(() => standIn.attentions()).toBe(1);
  });

  it("is not waited for to undo what a run left: its connection is ended, and another taken", async () => {
    let first = true;
    const { standIn, connection } = await source(
      {
        answers,
        neverAnswers: (text) => {
          if (!first || !text.includes("ROLLBACK")) return false;
          first = false;
          return true;
        },
      },
      {},
      sqlserverContext(),
      { resetLimitMs: 100 },
    );
    expect(await rowsOf(await connection.run(sql("SELECT 1"), options()))).toEqual([[1]]);
    expect(await rowsOf(await connection.run(sql("SELECT 2"), options()))).toEqual([[1]]);
    expect(standIn.logins).toHaveLength(2);
  });

  it("does not keep a data source from closing", async () => {
    const { standIn, connection } = await source(
      {
        answers: always({ columns: [{ name: "a", type: "int" }], rows: [[1]], works: 60_000 }),
        ignoresAttention: true,
      },
      {},
      sqlserverContext(),
      { cancelLimitMs: 60_000, closeLimitMs: 200 },
    );
    const run = failure(connection.run(sql("SELECT 1"), options()));
    await vi.waitFor(() => expect(standIn.sessions()[0]?.running).toBe(`novi-run-${RUN_ID}`));
    await connection.close();
    expect((await run).code).toBe("query-cancelled");
    await vi.waitFor(() => expect(standIn.sessions()).toEqual([]));
  });
});
