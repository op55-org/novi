import { readFileSync } from "node:fs";
import {
  attr,
  call,
  col,
  collectionRoutes,
  type DataGrant,
  dashboardRoutes,
  datasourceRoutes,
  draftRoutes,
  EVERYONE_GROUP_ID,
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
 * in, done on the server. Where a page has a table of cases, its rows are
 * written out here whole, each beside what is then done: a cell changed, or
 * a row added, moved, or taken out, fails until its case is looked at.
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

/** Gives the groups of `regional`, their own and Everyone, these grants and no others, as saving the page does. */
async function give(...grants: DataGrant[]): Promise<void> {
  const { admin } = world.clients;
  const params = { id: world.ids.source };
  const held = await admin.ok(permissionRoutes.data, { params });
  const theirs = [world.ids.regionalGroup, EVERYONE_GROUP_ID];
  const others = held.grants.filter((each) => !theirs.includes(each.groupId));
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

/**
 * Saves a dashboard whose one card counts orders, those of one status where
 * it is given, with a filter on a column the card does not show; answers its id.
 */
async function countFilteredBy(column: string, via?: string, status?: string): Promise<string> {
  const { admin } = world.clients;
  const collectionId = world.ids.shared;
  const name = `Orders, by ${column}`;
  const stage = {
    ...(status ? { filters: [call("=", [col("status"), lit(status)])] } : {}),
    aggregations: [{ name: "count", expr: call("count", []) }],
  };
  const question = await admin.ok(questionRoutes.create, {
    body: { name, collectionId, query: { ...world.table("orders"), stages: [stage] } },
  });
  const { id, revision } = await admin.ok(dashboardRoutes.create, { body: { name, collectionId } });
  const target = {
    type: "column" as const,
    stage: 0,
    column: via ? col(column, { via: [via] }) : col(column),
  };
  const values = { source: "targets" as const };
  const place = { id: newId(), tabId: null, x: 0, y: 0, w: 4, h: 4 };
  await admin.ok(dashboardRoutes.save, {
    params: { id },
    body: {
      revision,
      name,
      description: null,
      tabs: [],
      parameters: [{ id: column, name: column, slug: column, type: "text", values }],
      cards: [
        {
          ...place,
          kind: "question",
          questionId: question.id,
          wiring: [{ parameterId: column, target }],
        },
      ],
    },
  });
  return id;
}

/** What a filter of such a dashboard lists to someone. */
const listed = async (who: TestClient, id: string, parameterId: string, search?: string) =>
  await who.ok(runRoutes.parameterValues, {
    params: { id, parameterId },
    body: search === undefined ? {} : { search },
  });

describe("admin/permissions.md, SQL", () => {
  const source = { kind: "source" } as const;
  const sql = () => grant(source, "query", { native: true });
  const everyone = { groupId: EVERYONE_GROUP_ID };
  interface Case {
    row: [access: string, writes: string, sees: string];
    writes: boolean;
    sees: boolean;
    /** The grants the row speaks of: each set is tried. */
    grants: () => DataGrant[][];
  }
  const CASES: Case[] = [
    {
      row: ["**can build questions and write SQL**, with nothing less inside", "Yes", "Yes"],
      writes: true,
      sees: true,
      grants: () => [[sql()]],
    },
    {
      row: ["The same, but one table or schema **can build questions**", "Yes", "Yes"],
      writes: true,
      sees: true,
      grants: () => [[sql(), onTable("orders", "query")]],
    },
    {
      row: [
        "The same, but one table or schema **can see saved questions**",
        "No",
        "Yes, of that table too",
      ],
      writes: false,
      sees: true,
      grants: () => [[sql(), onTable("orders", "view")]],
    },
    {
      row: ["The same, but one table or schema **cannot see anything**", "No", "No"],
      writes: false,
      sees: false,
      grants: () => [[sql(), onTable("orders", "none")]],
    },
    {
      row: ["The same, but one table with limited rows", "No", "No"],
      writes: false,
      sees: false,
      grants: () => [
        [sql(), onTable("orders", "query", call("=", [col("status"), lit("Completed")]))],
      ],
    },
    {
      row: [
        "**can build questions** or **can see saved questions**, with nothing less inside",
        "No",
        "Yes",
      ],
      writes: false,
      sees: true,
      grants: () => [[grant(source, "query")], [grant(source, "view")]],
    },
    {
      row: [
        "**can see saved questions** on each table, one by one, and **cannot see anything** on the data source",
        "No",
        "No",
      ],
      writes: false,
      sees: false,
      grants: () => [Object.keys(tables).map((name) => onTable(name, "view"))],
    },
    {
      row: [
        "Two groups that give every table between them, and neither the whole source",
        "No",
        "No",
      ],
      writes: false,
      sees: false,
      grants: () => [
        [
          grant(source, "view"),
          onTable("orders", "none"),
          { ...onTable("orders", "view"), ...everyone },
        ],
      ],
    },
  ];

  it("is the table the page has", () => {
    expect(tableUnder("admin/permissions.md", "SQL", "The group's access")).toEqual(
      CASES.map(({ row }) => row),
    );
  });

  it.each(CASES)("$row", async ({ writes, sees, grants }) => {
    const { regional } = world.clients;
    const id = world.ids.questions.native;
    for (const given of grants()) {
      await give(...given);
      const written = { body: { query: world.native("SELECT count(*) AS n FROM orders") } };
      if (writes) {
        expect((await runResult(regional, runRoutes.adHoc, written)).rowCount).toBe(1);
      } else {
        expect((await runError(regional, runRoutes.adHoc, written)).code).toBe("forbidden");
      }
      // Saved SQL that reads Orders, the table that differs: running it, and opening it.
      if (sees) {
        expect((await rowsOf(regional, id)).length).toBeGreaterThan(0);
        await regional.ok(questionRoutes.get, { params: { id } });
      } else {
        expect((await runError(regional, runRoutes.question, saved(id))).code).toBe("forbidden");
        await regional.fails(questionRoutes.get, { params: { id } }, "forbidden");
      }
      // A schema's own access counts as a table's: the sample has no schemas to try it on.
      const [whole, ...less] = given;
      if (whole?.scope.kind !== "source" || less.some((each) => each.rowPolicy !== undefined)) {
        continue;
      }
      const schema = { kind: "schema", schema: "payroll" } as const;
      const access = resolveGroupSourceAccess(
        [whole, ...less.map((each) => ({ ...each, scope: schema }))],
        world.ids.regionalGroup,
        world.ids.source,
      );
      expect([access.native, access.level !== "none"]).toEqual([writes, sees]);
    }
  });
});

describe("admin/permissions.md, Data", () => {
  interface Case {
    row: [choice: string, lets: string];
    level: DataGrant["level"];
    native?: boolean;
    may: string[];
  }
  const VIEW = ["saved", "file", "filter"];
  const CASES: Case[] = [
    { row: ["**cannot see anything**", "Nothing of this data."], level: "none", may: [] },
    {
      row: [
        "**can see saved questions**",
        "See the answers of saved questions and dashboards that use it, and download them. On a dashboard, change its filters and pick from the values they list, also of a column no card shows: [what a filter lists](../dashboards/filters.md#what-a-filter-lists).",
      ],
      level: "view",
      may: VIEW,
    },
    {
      row: [
        "**can build questions**",
        "Also ask their own, of every column, and look into a value.",
      ],
      level: "query",
      may: [...VIEW, "own", "values"],
    },
    {
      row: [
        "**can build questions and write SQL**",
        "Also write SQL. It is for a whole data source, since SQL can read any table there.",
      ],
      level: "query",
      native: true,
      may: [...VIEW, "own", "values", "sql"],
    },
  ];
  let filtered = "";
  beforeAll(async () => {
    filtered = await countFilteredBy("channel");
  });

  it("is the table the page has", () => {
    expect(tableUnder("admin/permissions.md", "Data", "Choice")).toEqual(
      CASES.map(({ row }) => row),
    );
  });

  it.each(CASES)("$row.0", async ({ level, native, may }) => {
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
        const choices = await regional.call(runRoutes.parameterValues, {
          params: { id: filtered, parameterId: "channel" },
          body: {},
        });
        if (choices.status !== 200) return false;
        const all = resultRows(
          await runResult(admin, runRoutes.adHoc, {
            body: { query: countBy("orders", "channel") },
          }),
        );
        const values = (choices.body as { values: { value: unknown }[] }).values;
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

describe("dashboards/filters.md, what a filter lists", () => {
  it("is what the question reads, and no more than the person may", async () => {
    const { admin, regional } = world.clients;
    await give(grant({ kind: "source" }, "view"));
    const valuesOf = async (id: string, parameterId: string, search?: string) =>
      (await listed(regional, id, parameterId, search)).values.map(({ value }) => value);

    const every = await countFilteredBy("status");
    expect((await valuesOf(every, "status")).length).toBeGreaterThan(1);
    const completed = await countFilteredBy("status", undefined, "Completed");
    expect(await valuesOf(completed, "status")).toEqual(["Completed"]);
    expect(await valuesOf(completed, "status", "Cancel")).toEqual([]);

    const names = await countFilteredBy("name", "customer_id");
    expect((await listed(regional, names, "name")).truncated).toBe(true);

    const countries = await countFilteredBy("country", "customer_id");
    expect((await valuesOf(countries, "country")).length).toBeGreaterThan(1);
    const { user } = await regional.me();
    await changePerson(admin, user.id, { attributes: { country: "Germany" } });
    await give(
      grant({ kind: "source" }, "view"),
      onTable("customers", "view", call("=", [col("country"), attr("country")])),
    );
    expect(await valuesOf(countries, "country")).toEqual(["Germany"]);
  });
});

describe("admin/permissions.md, Limit the rows", () => {
  type Shown = "any" | "none" | "nothing";
  interface Case {
    row: [value: string, is: string, isNot: string];
    value: string | string[] | undefined;
    is: Shown;
    isNot: Shown;
  }
  const CASES: Case[] = [
    {
      row: ["Germany", "Germany's rows", "Every row but Germany's"],
      value: "Germany",
      is: "any",
      isNot: "none",
    },
    {
      row: ["Germany and France", "Rows of any of them", "Rows of none of them"],
      value: ["Germany", "France"],
      is: "any",
      isNot: "none",
    },
    {
      row: ["Not set", "No rows", "No rows"],
      value: undefined,
      is: "nothing",
      isNot: "nothing",
    },
  ];

  it("is the table the page has", () => {
    expect(
      tableUnder("admin/permissions.md", "Limit the rows", "The person's `country` is"),
    ).toEqual(CASES.map(({ row }) => row));
  });

  it.each(CASES)("$row", async ({ row: [words], value, is, isNot }) => {
    const { admin, regional } = world.clients;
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
    for (const [operator, shown] of [
      ["=", is],
      ["!=", isNot],
    ] as const) {
      await give(onTable("customers", "view", call(operator, [col("country"), attr("country")])));
      const seen = (await rowsOf(regional, question.id)).map((row) => row.country);
      const expected =
        shown === "nothing"
          ? []
          : all.filter((country) => mine.includes(String(country)) === (shown === "any"));
      expect(seen.sort(), operator).toEqual(expected.sort());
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
    interface Case {
      row: [keptTo: string, into: string];
      limit: string[] | null;
      into: string[];
      not: string[];
    }
    const CASES: Case[] = [
      {
        row: ["No collection", "**My items**, and the collections in it."],
        limit: null,
        into: [user.personalCollectionId, own.id],
        not: [world.ids.shared, inside.id],
      },
      {
        row: [
          "A collection",
          "That one and every collection inside it, also those made later, where you may edit. In a shared one, [others see it](../share/who-sees-what.md), and those inside can be open to more people than the one you chose.",
        ],
        limit: [world.ids.shared],
        into: [world.ids.shared, inside.id],
        not: [user.personalCollectionId, world.ids.finance],
      },
    ];
    const rows = tableUnder(
      "account/agents.md",
      "What it makes",
      "Under **Advanced options**, you keep it to",
    );
    expect(rows).toEqual(CASES.map(({ row }) => row));

    for (const { limit, into, not } of CASES) {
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

describe("account/agents.md, what it makes", () => {
  it("is the table the page has", () => {
    expect(tableUnder("account/agents.md", "What it makes", "With")).toEqual([
      [
        "**Save drafts for me to open**",
        "Leaves you a draft, and a link to it. The link opens it as unsaved changes.",
        "You alone, until you save it. Not even administrators.",
      ],
      [
        "**Publish its drafts** as well",
        "Also saves a draft as a question or dashboard, without waiting for you. It can make a new one, or [replace one](#what-it-cannot-replace).",
        "At once: a dashboard, everyone who may see the collection; a question, those of them who may also see the data it reads.",
      ],
    ]);
  });

  it("is seen by those, and replaces no question written in SQL", async () => {
    const { admin, analyst, viewer, contentOnly } = world.clients;
    await turnOnAgents(admin, { results: "rows" });
    const collectionId = world.ids.shared;
    const token = await makeToken(
      analyst,
      ["data:read", "data:sql", "drafts:write", "content:publish"],
      { collectionIds: [collectionId] },
    );
    const agent = await connect(world.server, token.secret);
    const use = async (name: string, args: Record<string, unknown>) =>
      structured(await agent.callTool({ name, arguments: args })) as {
        draft?: { id: string };
        published?: { id: string };
        error?: { code: string };
      };
    try {
      const query = countBy("orders", "channel");
      const question = await use("draft_question", { name: "By channel", collectionId, query });
      const drafted = question.draft?.id ?? "";
      for (const who of [admin, viewer]) {
        await who.fails(draftRoutes.get, { params: { id: drafted } }, "not-found");
      }
      const change = "Counts orders.";
      const id =
        (await use("publish_draft", { draftId: drafted, change })).published?.id ?? "missing";
      const names = async (who: TestClient) =>
        (await who.ok(collectionRoutes.items, { params: { id: collectionId }, query: {} })).items;
      expect((await names(viewer)).some((item) => item.id === id)).toBe(true);
      await viewer.ok(questionRoutes.get, { params: { id } });
      // Someone who may see the collection and not the data.
      expect((await names(contentOnly)).some((item) => item.id === id)).toBe(false);
      await contentOnly.fails(questionRoutes.get, { params: { id } }, "forbidden");
      expect((await runError(contentOnly, runRoutes.question, saved(id))).code).toBe("forbidden");

      const place = { id: newId(), tabId: null, x: 0, y: 0, w: 4, h: 4 };
      const cards = [{ ...place, kind: "question", questionId: id }];
      const board = await use("draft_dashboard", { name: "Channels", collectionId, cards });
      const made = await use("publish_draft", { draftId: board.draft?.id, change });
      const dashboard = made.published?.id ?? "missing";
      expect((await names(contentOnly)).some((item) => item.id === dashboard)).toBe(true);
      await contentOnly.ok(dashboardRoutes.get, { params: { id: dashboard } });

      // Its person may change saved SQL; the agent may not replace it.
      const params = { id: world.ids.questions.native };
      const sql = await analyst.ok(questionRoutes.get, { params });
      expect(sql.canEditQuery).toBe(true);
      const refused = await use("draft_question", {
        name: sql.name,
        query,
        replaces: { questionId: params.id, revision: sql.revision },
      });
      expect(refused.error?.code).toBe("unsupported");
    } finally {
      await agent.close();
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
