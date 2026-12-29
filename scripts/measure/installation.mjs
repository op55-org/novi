// The installation `pnpm measure` measures, as a company has one: what it
// holds, made through the API where a request costs a few milliseconds,
// and through the application database (`apps/server/scripts/
// seed-installation.ts`, while no server runs) for the 2,000 people and
// 5,000 questions, whose requests would take minutes.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, SERVER, tail } from "../served-app.mjs";
import { COUNTRIES, SIZES } from "./data.mjs";

export const ADMIN = {
  email: "ada@example.com",
  password: "measure-administrator",
  name: "Ada Admin",
};
/** The password of the others who can sign in. */
const COLLEAGUE_PASSWORD = "measure-a-colleague";
const EVERYONE = "00000000-0000-7000-8000-000000000001";
const ROOT_COLLECTION = "00000000-0000-7000-8000-000000000010";

export const COUNTS = {
  people: 2_000,
  groups: 100,
  collections: 300,
  questions: 5_000,
  /** Of the questions, those in the collection the list scene opens. */
  inLargest: 2_000,
  cards: 24,
};
/** How long a data source's sync may take, in milliseconds. */
const SYNC_TIMEOUT_MS = 10 * 60_000;

/** A client of the API at `base` that keeps its session and throws on a refusal. */
export function client(base) {
  let cookie = "";
  const send = async (method, path, body) => {
    const response = await fetch(`${base}/api/v1/${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Origin: base,
        "X-Novi-Request": "1",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = response.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((line) => line.split(";")[0]).join("; ");
    if (!response.ok) {
      throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
    }
    return response.json();
  };
  return Object.assign(send, {
    signIn: ({ email, password }) => send("POST", "auth/sign-in", { email, password }),
    /** The session, as the browser's cookies. */
    cookies: () =>
      cookie.split("; ").map((each) => {
        const at = each.indexOf("=");
        return { name: each.slice(0, at), value: each.slice(at + 1), url: base };
      }),
    header: () => cookie,
  });
}

const column = (name) => ({ type: "column", name });
const call = (fn, args, options) => ({ type: "call", fn, args, ...(options ? { options } : {}) });
const count = { name: "count", expr: call("count", []) };
const revenue = { name: "sum", expr: call("sum", [column("total")]) };
const average = { name: "avg", expr: call("avg", [column("total")]) };
const items = { name: "items", expr: call("sum", [column("quantity")]) };
const by = (name) => ({ name, expr: column(name) });
const per = (unit) => ({
  name: "ordered_at",
  expr: call("time-bucket", [column("ordered_at")], { unit }),
});

/** The 24 questions of the dashboard: tiles, charts, and tables over the orders. */
const CARDS = [
  ["Orders", { aggregations: [count] }],
  ["Revenue", { aggregations: [revenue] }],
  ["Average order", { aggregations: [average] }],
  ["Items sold", { aggregations: [items] }],
  ["Orders by month", { breakouts: [per("month")], aggregations: [count] }],
  ["Revenue by month", { breakouts: [per("month")], aggregations: [revenue] }],
  ["Orders by status", { breakouts: [by("status")], aggregations: [count] }],
  ["Revenue by channel", { breakouts: [by("channel")], aggregations: [revenue] }],
  ["Revenue by country", { breakouts: [by("country")], aggregations: [revenue] }],
  ["Orders by category", { breakouts: [by("category")], aggregations: [count] }],
  ["Orders by week", { breakouts: [per("week")], aggregations: [count] }],
  ["Average by month", { breakouts: [per("month")], aggregations: [average] }],
  ["Orders by day", { breakouts: [per("day")], aggregations: [count] }],
  ["Status by channel", { breakouts: [by("channel"), by("status")], aggregations: [count] }],
  ["Channel by month", { breakouts: [per("month"), by("channel")], aggregations: [revenue] }],
  ["Category by month", { breakouts: [per("month"), by("category")], aggregations: [revenue] }],
  ["Items by category", { breakouts: [by("category")], aggregations: [items] }],
  ["Average by country", { breakouts: [by("country")], aggregations: [average] }],
  ["Orders by quarter", { breakouts: [per("quarter")], aggregations: [count] }],
  ["Revenue by status", { breakouts: [by("status")], aggregations: [revenue] }],
  ["Revenue by city", { breakouts: [by("city")], aggregations: [revenue, count] }],
  ["Revenue by product", { breakouts: [by("product")], aggregations: [revenue, count] }],
  ["Country and category", { breakouts: [by("country"), by("category")], aggregations: [count] }],
  [
    "Latest orders",
    {
      fields: ["id", "ordered_at", "status", "channel", "country", "total"].map(column),
      orderBy: [{ by: column("ordered_at"), direction: "desc" }],
      limit: 500,
    },
  ],
];

const query = (datasourceId, stage, table = "orders", schema = "public") => ({
  type: "structured",
  version: 1,
  datasourceId,
  source: { type: "table", schema, table },
  stages: [stage],
});

/**
 * Adds a data source and waits for its first sync. Its results are not kept,
 * so each pass of a scene asks its engine; the scenes that show what keeping
 * them is worth set it themselves.
 */
async function addSource(admin, body) {
  const source = await admin("POST", "datasources", { ...body, cacheTtlSeconds: null });
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  for (;;) {
    const { sync } = await admin("GET", `datasources/${source.id}`);
    if (sync.status === "ok") return source.id;
    if (sync.status === "failed") throw new Error(`Syncing ${body.name}: ${sync.lastError}`);
    if (Date.now() > deadline) throw new Error(`${body.name} did not finish its first sync.`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

const postgresSettings = (address) => {
  const url = new URL(address);
  return {
    host: url.hostname,
    port: Number(url.port),
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    tls: "disable",
  };
};

/** Adds someone and sets their password through their invitation, as they would. */
async function invite(admin, base, person) {
  const { user, invitation } = await admin("POST", "users", person);
  const token = new URL(invitation.url).hash.replace(/^#token=/, "");
  await client(base)("POST", "auth/link/complete", { token, password: COLLEAGUE_PASSWORD });
  return { ...user, password: COLLEAGUE_PASSWORD };
}

/**
 * Everything the API makes: groups, collections, the three data sources,
 * grants with row policies, two people who are not administrators (Ana may
 * build questions on everything; Mia sees the orders of her countries),
 * the questions the rest are copies of, and a dashboard on each engine.
 * Returns what the scenes need, with `made`, how many of each it made, and
 * `copies`, which is for `seedDatabase`.
 */
export async function seedThroughApi({ base, catalogUrl, shopUrl, ordersFile }) {
  const admin = client(base);
  const made = { contentGrants: 0, dataGrants: 0, rowPolicies: 0, questions: 0 };
  await admin.signIn(ADMIN);

  const catalogSource = {
    name: "Company ledger",
    engine: "postgres",
    settings: postgresSettings(catalogUrl),
    access: "none",
    // Sampling 2,000 tables, one after another, would run through every scene.
    profiling: false,
  };
  const catalog = await addSource(admin, catalogSource);
  const shop = { settings: postgresSettings(shopUrl), engine: "postgres" };
  const file = { settings: { path: ordersFile }, engine: "duckdb" };
  const sources = {
    catalog,
    postgres: await addSource(admin, { name: "Orders", ...shop, access: "none" }),
    duckdb: await addSource(admin, { name: "Orders file", ...file, access: "none" }),
  };

  const groups = [];
  for (let n = 1; n <= COUNTS.groups; n++) {
    const name = n === 1 ? "Analysts" : n === 2 ? "Country desk" : `Team ${n}`;
    groups.push((await admin("POST", "groups", { name })).id);
  }
  const [analysts, desk] = groups;

  // Twenty at the top, the others inside them.
  const collections = [];
  for (let n = 0; n < COUNTS.collections; n++) {
    const name = n === 0 ? "Everything we ask" : `Collection ${n + 1}`;
    const parentId = n < 20 ? ROOT_COLLECTION : collections[1 + (n % 19)];
    collections.push((await admin("POST", "collections", { name, parentId })).id);
  }

  // Everyone sees the shared collections but every third, which three groups open.
  const content = await admin("GET", "permissions/content");
  const opening = [
    { groupId: EVERYONE, collectionId: ROOT_COLLECTION, level: "view" },
    { groupId: analysts, collectionId: ROOT_COLLECTION, level: "edit" },
    ...collections.flatMap((collectionId, n) =>
      n % 3 === 2
        ? [
            { groupId: EVERYONE, collectionId, level: "none" },
            ...[0, 1, 2].map((turn) => ({
              groupId: groups[2 + ((n + turn * 7) % (groups.length - 2))],
              collectionId,
              level: turn === 0 ? "edit" : "view",
            })),
          ]
        : [],
    ),
  ];
  await admin("PUT", "permissions/content", { revision: content.revision, grants: opening });
  made.contentGrants = opening.length;

  // Data: a schema of the ledger for each team and a table of another with a policy; the
  // orders for everyone's desk by country, and whole for the analysts.
  const tables = [];
  for (let cursor; tables.length < groups.length; ) {
    const search = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
    const part = await admin("GET", `datasources/${catalog}/table-list?${search}`);
    tables.push(...part.tables);
    cursor = part.nextCursor;
    if (!cursor) break;
  }
  const grant = async (datasourceId, grants) => {
    const { revision } = await admin("GET", `permissions/data/${datasourceId}`);
    await admin("PUT", `permissions/data/${datasourceId}`, {
      revision,
      grants: grants.map((each) => ({ datasourceId, ...each })),
    });
    made.dataGrants += grants.length;
    made.rowPolicies += grants.filter((each) => each.rowPolicy).length;
  };
  const whole = { groupId: analysts, scope: { kind: "source" }, level: "query", native: true };
  await grant(catalog, [
    whole,
    ...groups.slice(1).flatMap((groupId, n) => [
      {
        groupId,
        scope: { kind: "schema", schema: `area_${1 + (n % SIZES.schemas)}` },
        level: "view",
      },
      {
        groupId,
        scope: { kind: "table", tableId: tables[n].id },
        level: "query",
        rowPolicy: call("=", [column("account_id"), { type: "attribute", name: "account" }]),
      },
    ]),
  ]);
  for (const datasourceId of [sources.postgres, sources.duckdb]) {
    const { tables: held } = await admin("GET", `datasources/${datasourceId}/table-list`);
    await grant(datasourceId, [
      whole,
      {
        groupId: desk,
        scope: { kind: "table", tableId: held[0].id },
        level: "query",
        rowPolicy: call("=", [column("country"), { type: "attribute", name: "country" }]),
      },
    ]);
  }

  const person = (name, groupIds, attributes = {}) =>
    invite(admin, base, { name, email: `${name.split(" ")[0]}@example.com`, groupIds, attributes });
  const ana = await person("Ana Analyst", [analysts, groups[10], groups[11]]);
  const mia = await person("Mia Member", [desk, groups[20], groups[21], groups[22]], {
    account: 7,
    country: COUNTRIES.slice(0, 12),
  });

  const largest = collections[0];
  const question = (name, asked) => {
    made.questions++;
    return admin("POST", "questions", { name, collectionId: largest, query: asked });
  };
  const dashboards = {};
  const copies = [];
  const everyOrder = {};
  let atLimit;
  for (const engine of ["duckdb", "postgres"]) {
    const datasourceId = sources[engine];
    const schema = engine === "duckdb" ? "main" : "public";
    const said = engine === "duckdb" ? "the file" : "PostgreSQL";
    const save = (name, stage) =>
      question(`${name}, ${said}`, query(datasourceId, stage, "orders", schema));
    const cards = [];
    for (const [index, [name, stage]] of CARDS.entries()) {
      const { id } = await save(name, stage);
      copies.push(id);
      const tile = index < 4;
      const row = index - 4;
      cards.push({
        kind: "question",
        id: randomUUID(),
        tabId: null,
        questionId: id,
        ...(tile
          ? { x: index * 6, y: 0, w: 6, h: 4 }
          : { x: (row % 2) * 12, y: 4 + Math.floor(row / 2) * 8, w: 12, h: 8 }),
        wiring: ["ordered_at", "status", "channel", "country"].map((name) => ({
          parameterId: name,
          target: { type: "column", stage: 0, column: column(name) },
        })),
      });
    }
    const dashboard = await admin("POST", "dashboards", {
      name: `Shop overview, ${said}`,
      collectionId: ROOT_COLLECTION,
    });
    const listed = { type: "text", multiple: true, values: { source: "targets" } };
    await admin("PUT", `dashboards/${dashboard.id}`, {
      revision: dashboard.revision,
      name: dashboard.name,
      description: null,
      parameters: [
        { id: "ordered_at", slug: "ordered", name: "Ordered", type: "date-range" },
        { id: "status", slug: "status", name: "Status", ...listed },
        { id: "channel", slug: "channel", name: "Channel", ...listed },
        { id: "country", slug: "country", name: "Country", ...listed },
      ],
      tabs: [],
      cards,
    });
    dashboards[engine] = dashboard.id;
    // Sorted, so the table reads on past the row limit on either engine.
    const newest = [{ by: column("ordered_at"), direction: "desc" }];
    everyOrder[engine] = (await save("Every order", { orderBy: newest })).id;
    if (engine === "postgres") {
      const stage = { orderBy: [{ by: column("id"), direction: "asc" }], limit: 10_000 };
      atLimit = (await save("Ten thousand orders", stage)).id;
    }
  }
  const entries = { breakouts: [by("account_id")], aggregations: [count] };
  const ledger = await question(
    "Ledger entries by account",
    query(catalog, entries, "ledger_0001", "area_1"),
  );
  copies.push(ledger.id);

  return {
    sources,
    people: { admin: ADMIN, ana, mia },
    dashboards,
    everyOrder,
    atLimit,
    catalogSource,
    largest,
    group: groups[4],
    made,
    copies: { groups: groups.slice(2), collections, largest, questions: copies },
  };
}

/** The rest, written to the application database of a server that is stopped, started with `env`. */
export async function seedDatabase(installation, { out, env }) {
  const plan = join(out, "seed.json");
  writeFileSync(
    plan,
    JSON.stringify({
      ...installation.copies,
      people: COUNTS.people - Object.keys(installation.people).length,
      // Those the API made are all in the largest collection.
      questionCount: COUNTS.questions - installation.made.questions,
      inLargest: COUNTS.inLargest - installation.made.questions,
      countries: COUNTRIES,
    }),
  );
  const log = join(out, "seed.log");
  const seeded = await run(process.execPath, ["scripts/seed-installation.ts", plan], {
    cwd: SERVER,
    env,
    log,
    listed: true,
  });
  if (seeded.code !== 0) throw new Error(`Seeding failed. Its log is ${log}.\n${tail(log)}`);
}

const said = (number) => number.toLocaleString("en-US");

/** What an installation holds, in the counts its seeding made. */
export const sizesOf = ({ made }) =>
  [
    `${said(COUNTS.people)} people in ${said(COUNTS.groups)} groups`,
    `${said(COUNTS.questions)} questions, ${said(COUNTS.inLargest)} of them in one of ${said(COUNTS.collections)} collections`,
    `${said(made.contentGrants)} grants on collections`,
    `${said(made.dataGrants)} on data, ${said(made.rowPolicies)} of them with a row policy`,
    `${said(SIZES.tables)} tables of ${said(SIZES.fieldsPerTable)} fields`,
    `${said(SIZES.orders)} orders on each engine`,
  ].join("; ");

/**
 * What `--hold` says of an installation being served: where it is, whom to
 * sign in as, and what to open. No password, and nothing of how a database
 * is reached: what a script prints is kept by terminals and logs.
 */
export function introduction({ people, dashboards, everyOrder, largest }, base) {
  return [
    `${base}, until Ctrl-C. Sign in as`,
    ...Object.values(people).map(({ email }) => `  ${email}`),
    "with the passwords in scripts/measure/installation.mjs, and open",
    ...Object.values(dashboards).map((id) => `  ${base}/dashboard/${id}`),
    ...Object.values(everyOrder).map((id) => `  ${base}/question/${id}`),
    `  ${base}/collection/${largest}`,
  ].join("\n");
}
