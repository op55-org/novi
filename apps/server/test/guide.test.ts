import { readFileSync } from "node:fs";
import {
  attr,
  call,
  col,
  collectionRoutes,
  type DataGrant,
  dashboardRoutes,
  datasourceRoutes,
  type Expr,
  lit,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  type RunEvent,
  resolveGroupSourceAccess,
  resultRows,
  runRoutes,
  settingsRoutes,
  visitorRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import {
  buildSampleWorld,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import { changePerson, changeSource, type TestClient } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * What the guide says of who sees what, and of the zone a day is counted
 * in, done on the server. Where a page has a table of cases, each row of it
 * is one case here, by its words: a row changed or added without its case
 * fails.
 */

/** The rows of the table under a heading of a page of the guide, as cells of Markdown. */
function tableUnder(page: string, heading: string, first: string): string[][] {
  const text = readFileSync(new URL(`../../../docs/guide/${page}`, import.meta.url), "utf8");
  const section = text.split(/^## /m).find((part) => part.startsWith(`${heading}\n`));
  const lines = (section ?? "").split("\n");
  const head = lines.findIndex((line) => line.startsWith(`| ${first} |`));
  if (head === -1) throw new Error(`${page} has no table "${first}" under "${heading}".`);
  const rows: string[][] = [];
  for (const line of lines.slice(head + 2)) {
    if (!line.startsWith("|")) break;
    rows.push(
      line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  }
  return rows;
}

type Rows = ReturnType<typeof resultRows>;

let world: SampleWorld;
let tables: Record<string, string>;
beforeAll(async () => {
  world = await buildSampleWorld();
  const found = await tablesWithFields(world.clients.admin, world.ids.source);
  tables = Object.fromEntries(found.map((table) => [table.name, table.id]));
}, 120_000);
afterAll(async () => world?.stop());

const grant = (
  scope: DataGrant["scope"],
  level: DataGrant["level"],
  more: Partial<DataGrant> = {},
): DataGrant => ({
  groupId: world.ids.regionalGroup,
  datasourceId: world.ids.source,
  scope,
  level,
  ...more,
});
const onTable = (name: string, level: DataGrant["level"], rowPolicy?: Expr) =>
  grant({ kind: "table", tableId: tables[name] ?? "" }, level, rowPolicy ? { rowPolicy } : {});

/** Gives the group of `regional` these grants and no others, as saving the page does. */
async function give(...grants: DataGrant[]): Promise<void> {
  const { admin } = world.clients;
  const params = { id: world.ids.source };
  const held = await admin.ok(permissionRoutes.data, { params });
  const others = held.grants.filter((each) => each.groupId !== world.ids.regionalGroup);
  await admin.ok(permissionRoutes.replaceData, {
    params,
    body: { revision: held.revision, grants: [...others, ...grants] },
  });
}

const saved = (id: string) => ({ params: { id }, body: {} });
const rowsOf = async (who: TestClient, id: string): Promise<Rows> =>
  resultRows(await runResult(who, runRoutes.question, saved(id)));
const countBy = (table: string, column: string) => ({
  ...world.table(table),
  stages: [
    {
      breakouts: [{ name: column, expr: col(column) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

describe("admin/permissions.md, SQL", () => {
  const WHOLE = "**can build questions and write SQL**, with nothing less inside";
  const source = { kind: "source" } as const;
  const sql = () => grant(source, "query", { native: true });
  const CASES: Record<string, () => DataGrant[][]> = {
    [WHOLE]: () => [[sql()]],
    "The same, but one table or schema **can build questions**": () => [
      [sql(), onTable("orders", "query")],
    ],
    "The same, but one table or schema **can see saved questions**": () => [
      [sql(), onTable("orders", "view")],
    ],
    "The same, but one table or schema **cannot see anything**": () => [
      [sql(), onTable("orders", "none")],
    ],
    "The same, but one table with limited rows": () => [
      [sql(), onTable("orders", "query", call("=", [col("status"), lit("Completed")]))],
    ],
    "**can build questions** or **can see saved questions**, with nothing less inside": () => [
      [grant(source, "query")],
      [grant(source, "view")],
    ],
  };
  const rows = tableUnder("admin/permissions.md", "SQL", "The group's access");

  it("has a case for each row", () => {
    expect(rows.map(([access]) => access)).toEqual(Object.keys(CASES));
  });

  it.each(rows)("%s: writes %s, sees %s", async (access = "", writes = "", sees = "") => {
    for (const grants of CASES[access]?.() ?? []) {
      await give(...grants);
      const { regional } = world.clients;
      const written = { body: { query: world.native("SELECT count(*) AS n FROM orders") } };
      if (writes === "Yes") {
        expect((await runResult(regional, runRoutes.adHoc, written)).rowCount).toBe(1);
      } else {
        expect((await runError(regional, runRoutes.adHoc, written)).code).toBe("forbidden");
      }
      // Saved SQL that reads Orders, the table that differs.
      const id = world.ids.questions.native;
      if (sees.startsWith("Yes")) {
        expect((await rowsOf(regional, id)).length).toBeGreaterThan(0);
      } else {
        expect((await runError(regional, runRoutes.question, saved(id))).code).toBe("forbidden");
      }
      // A schema's own access counts as a table's: the sample has no schemas to try it on.
      const [whole, ...less] = grants;
      if (whole === undefined || less.some((each) => each.rowPolicy !== undefined)) continue;
      const schema = { kind: "schema", schema: "payroll" } as const;
      const access = resolveGroupSourceAccess(
        [whole, ...less.map((each) => ({ ...each, scope: schema }))],
        world.ids.regionalGroup,
        world.ids.source,
      );
      expect([access.native, access.level !== "none"]).toEqual([
        writes === "Yes",
        sees.startsWith("Yes"),
      ]);
    }
  });
});

describe("admin/permissions.md, Data", () => {
  // What each choice adds to the one before it, by the words of its row.
  const CASES: Record<string, { level: DataGrant["level"]; native?: boolean; may: string[] }> = {
    "**cannot see anything**": { level: "none", may: [] },
    "**can see saved questions**": { level: "view", may: ["saved", "file", "filter"] },
    "**can build questions**": {
      level: "query",
      may: ["saved", "file", "filter", "own", "values"],
    },
    "**can build questions and write SQL**": {
      level: "query",
      native: true,
      may: ["saved", "file", "filter", "own", "values", "sql"],
    },
  };
  const rows = tableUnder("admin/permissions.md", "Data", "Choice");
  let filtered = "";

  beforeAll(async () => {
    // A count of orders, filtered by a column it does not show.
    const { admin } = world.clients;
    const name = "Filtered count";
    const orders = await admin.ok(questionRoutes.create, {
      body: {
        name,
        collectionId: world.ids.shared,
        query: {
          ...world.table("orders"),
          stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
        },
      },
    });
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name, collectionId: world.ids.shared },
    });
    filtered = made.id;
    const target = { type: "column" as const, stage: 0, column: col("channel") };
    await admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        revision: made.revision,
        name,
        description: null,
        tabs: [],
        parameters: [
          {
            id: "channel",
            name: "Channel",
            slug: "channel",
            type: "text",
            values: { source: "targets" },
          },
        ],
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: orders.id,
            x: 0,
            y: 0,
            w: 4,
            h: 4,
            wiring: [{ parameterId: "channel", target }],
          },
        ],
      },
    });
  });

  it("has a case for each choice", () => {
    expect(rows.map(([choice]) => choice)).toEqual(Object.keys(CASES));
  });

  it.each(Object.entries(CASES))("%s", async (_choice, { level, native, may }) => {
    const { admin, regional } = world.clients;
    const id = world.ids.questions.byStatus;
    const { revision } = await admin.ok(questionRoutes.get, { params: { id } });
    await give(grant({ kind: "source" }, level, native ? { native } : {}));
    const answers = async (events: Promise<RunEvent[]>) =>
      (await events).some((event) => event.type === "result");
    const adHoc = (query: Query) =>
      answers(runEvents(regional, runRoutes.adHoc, { body: { query } }));
    const does: Record<string, () => Promise<boolean>> = {
      saved: () => answers(runEvents(regional, runRoutes.question, saved(id))),
      file: async () => {
        const body = { revision, format: "csv" as const };
        const file = await regional.call(runRoutes.downloadQuestion, { params: { id }, body });
        return file.status === 200;
      },
      filter: async () => {
        const listed = await regional.call(runRoutes.parameterValues, {
          params: { id: filtered, parameterId: "channel" },
          body: {},
        });
        if (listed.status !== 200) return false;
        const all = resultRows(
          await runResult(admin, runRoutes.adHoc, {
            body: { query: countBy("orders", "channel") },
          }),
        );
        const values = (listed.body as { values: { value: unknown }[] }).values;
        expect(values.map(({ value }) => value).sort()).toEqual(
          all.map(({ channel }) => channel).sort(),
        );
        return true;
      },
      own: () => adHoc(countBy("orders", "channel")),
      values: async () => {
        const params = { id: world.ids.fields["customers.name"] ?? "" };
        return (await regional.call(runRoutes.fieldValues, { params, query: {} })).status === 200;
      },
      sql: () => adHoc(world.native("SELECT count(*) AS n FROM orders")),
    };
    const did: string[] = [];
    for (const [what, attempt] of Object.entries(does)) if (await attempt()) did.push(what);
    expect(did).toEqual(may);
  });
});

describe("admin/permissions.md, Limit the rows", () => {
  const rows = tableUnder("admin/permissions.md", "Limit the rows", "The person's `country` is");
  const VALUES: Record<string, string | string[] | undefined> = {
    Germany: "Germany",
    "Germany and France": ["Germany", "France"],
    "Not set": undefined,
  };

  it.each(rows)("%s: is shows %s, is not shows %s", async (words = "", is = "", isNot = "") => {
    const { admin, regional } = world.clients;
    const value = VALUES[words];
    const mine = [value ?? []].flat();
    const { user } = await regional.me();
    await changePerson(admin, user.id, {
      attributes: value === undefined ? {} : { country: value },
    });
    const question = await admin.ok(questionRoutes.create, {
      body: {
        name: `Customers for ${words}`,
        collectionId: world.ids.shared,
        query: countBy("customers", "country"),
      },
    });
    const all = (await rowsOf(admin, question.id)).map((row) => row.country);
    for (const [operator, says] of [
      ["=", is],
      ["!=", isNot],
    ] as const) {
      await give(onTable("customers", "view", call(operator, [col("country"), attr("country")])));
      const seen = (await rowsOf(regional, question.id)).map((row) => row.country);
      const expected =
        says === "No rows"
          ? []
          : all.filter((country) => mine.includes(String(country)) === (operator === "="));
      expect(seen.sort(), `${operator} says "${says}"`).toEqual(expected.sort());
    }
  });
});

describe("admin/access-examples.md, each manager sees one country", () => {
  it("shows a manager what the page says of each card, and a visitor every country", async () => {
    const { admin, regional } = world.clients;
    const { user } = await regional.me();
    await changePerson(admin, user.id, { attributes: { country: "Germany" } });
    const limited = onTable("customers", "view", call("=", [col("country"), attr("country")]));
    await give(limited);
    const { byCountryVia, byCountryJoin, native } = world.ids.questions;
    const customers = await admin.ok(questionRoutes.create, {
      body: {
        name: "Customers by country",
        collectionId: world.ids.shared,
        query: countBy("customers", "country"),
      },
    });

    expect((await rowsOf(regional, customers.id)).map((row) => row.country)).toEqual(["Germany"]);
    for (const id of [byCountryVia, native]) {
      expect((await runError(regional, runRoutes.question, saved(id))).code).toBe("forbidden");
    }

    await give(limited, onTable("orders", "view"));
    const all = await rowsOf(admin, byCountryVia);
    const seen = await rowsOf(regional, byCountryVia);
    const total = (rows: Rows) => rows.reduce((sum, row) => sum + Number(row.count), 0);
    expect(new Set(seen.map((row) => row.country))).toEqual(new Set(["Germany", null]));
    expect(total(seen)).toBe(total(all));
    expect((await rowsOf(regional, byCountryJoin)).map((row) => row.country)).toEqual(["Germany"]);
    expect((await runError(regional, runRoutes.question, saved(native))).code).toBe("forbidden");

    await sharing(admin);
    const link = await makeLink(admin, { kind: "question", id: customers.id });
    const visitor = world.server.client();
    const page = await visitor.ok(visitorRoutes.page, {}, link.options);
    const shown = await answer(visitor, link, page.publicationId, page.cards[0]?.id ?? "");
    if (typeof shown === "string") throw new Error(shown);
    expect(resultRows(shown)).toHaveLength((await rowsOf(admin, customers.id)).length);
  });
});

describe("who can open it", () => {
  it("My items is open to its person and to administrators (share/who-sees-what.md)", async () => {
    const { admin, analyst, viewer } = world.clients;
    const { user } = await analyst.me();
    const mine = await analyst.ok(questionRoutes.create, {
      body: {
        name: "Mine",
        collectionId: user.personalCollectionId,
        query: countBy("orders", "status"),
      },
    });
    expect((await rowsOf(admin, mine.id)).length).toBeGreaterThan(0);
    await viewer.fails(questionRoutes.get, { params: { id: mine.id } }, "not-found");
  });

  it("a token publishes where the page says, and in what is inside it (account/agents.md)", async () => {
    const { admin, analyst, viewer } = world.clients;
    await turnOnAgents(admin, { results: "rows" });
    const inside = await admin.ok(collectionRoutes.create, {
      body: { name: "Inside", parentId: world.ids.shared },
    });
    const { user } = await analyst.me();
    const own = await analyst.ok(collectionRoutes.create, {
      body: { name: "Own", parentId: user.personalCollectionId },
    });
    const CASES: Record<string, { limit: string[] | null; into: string[]; not: string[] }> = {
      "No collection": {
        limit: null,
        into: [user.personalCollectionId, own.id],
        not: [world.ids.shared, inside.id],
      },
      "A collection": {
        limit: [world.ids.shared],
        into: [world.ids.shared, inside.id],
        not: [user.personalCollectionId, world.ids.finance],
      },
    };
    const rows = tableUnder(
      "account/agents.md",
      "What it makes",
      "Under **Advanced options**, you keep it to",
    );
    expect(rows.map(([keptTo]) => keptTo)).toEqual(Object.keys(CASES));

    for (const { limit, into, not } of Object.values(CASES)) {
      const token = await makeToken(
        analyst,
        ["drafts:write", "content:publish"],
        limit === null ? {} : { collectionIds: limit },
      );
      const agent = await connect(world.server, token.secret);
      const publish = async (collectionId: string) => {
        const drafted = await agent.callTool({
          name: "draft_question",
          arguments: { name: "Drafted", collectionId, query: countBy("orders", "status") },
        });
        if (drafted.isError) return null;
        const { draft } = structured(drafted) as { draft: { id: string } };
        const done = await agent.callTool({
          name: "publish_draft",
          arguments: { draftId: draft.id, change: "Counts orders." },
        });
        return done.isError
          ? null
          : (structured(done) as { published: { id: string } }).published.id;
      };
      try {
        for (const collectionId of into) {
          const id = await publish(collectionId);
          if (id === null) throw new Error("The draft was not published.");
          const made = await admin.ok(questionRoutes.get, { params: { id } });
          expect(made.collectionId).toBe(collectionId);
          if (limit !== null) await viewer.ok(questionRoutes.get, { params: { id } });
        }
        for (const collectionId of not) expect(await publish(collectionId)).toBeNull();
      } finally {
        await agent.close();
      }
    }
  });
});

describe("admin/settings.md, which zone a question is counted in", () => {
  it("is the question's, then the source's, then the site's", async () => {
    const { admin } = world.clients;
    const settings = await admin.ok(settingsRoutes.get, {});
    await admin.ok(settingsRoutes.update, {
      body: { revision: settings.revision, reportTimeZone: "Europe/Vienna" },
    });
    const zoneOf = async (timeZone?: string) => {
      const query = {
        ...countBy("orders", "status"),
        ...(timeZone ? { options: { timeZone } } : {}),
      };
      return (await runResult(admin, runRoutes.adHoc, { body: { query } })).timeZone;
    };
    expect(await zoneOf()).toBe("Europe/Vienna");
    const { settingsVersion } = await admin.ok(datasourceRoutes.get, {
      params: { id: world.ids.source },
    });
    await changeSource(admin, world.ids.source, { settingsVersion, timeZone: "America/New_York" });
    expect(await zoneOf()).toBe("America/New_York");
    expect(await zoneOf("Asia/Tokyo")).toBe("Asia/Tokyo");
  });
});
