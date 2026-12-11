#!/usr/bin/env node
// Prepares a running Novi, as a new installation leaves it, for the people,
// groups, permissions, and settings walkthrough (admin-people.steps):
// creates the first administrator when given the setup token, then adds a
// few people (one only invited), three groups, attributes, a collection,
// and grants on the sample data source, one of them a row policy another
// group lifts.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//   [NOVI_SCREENSHOT_SETUP_TOKEN=...] \
//     node scripts/walkthroughs/admin-people-prepare.mjs --base <url>
//
// It prints the environment variables the steps file reads (the
// administrator's name among them, which holds a blank: quote it in a
// shell). Running it again keeps what an earlier run added and sets the
// grants again.

const PASSWORD = "walkthrough-member";
const EVERYONE = "00000000-0000-7000-8000-000000000001";
const ROOT = "00000000-0000-7000-8000-000000000010";

const PEOPLE = [
  {
    email: "member@example.com",
    name: "Mia Horvat",
    accept: true,
    groups: ["Support"],
    attributes: { country: "Croatia" },
  },
  {
    email: "lena@example.com",
    name: "Lena Kovač",
    accept: true,
    groups: ["Support", "Analysts"],
    attributes: { country: ["Italy", "Austria"] },
  },
  { email: "marko@example.com", name: "Marko Petrović", accept: true, groups: ["Finance"] },
  { email: "dario@example.com", name: "Dario Ilić", accept: false, groups: ["Analysts"] },
];

const GROUPS = ["Analysts", "Finance", "Support"];

function parseArgs(argv) {
  const options = { base: null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--base" && value) options.base = value.replace(/\/$/, "");
    else throw new Error(`Unknown or incomplete option ${argv[i]}.`);
    i++;
  }
  if (!options.base) throw new Error("Give --base.");
  return options;
}

/** A client of the API that keeps its session cookie and sends the headers a change needs. */
function client(base) {
  let cookie = "";
  return async function send(method, path, body) {
    const response = await fetch(`${base}${path}`, {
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
    const json = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, json };
  };
}

function must(result, what) {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.json)}`);
  return result.json;
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const admin = client(base);
  const token = process.env.NOVI_SCREENSHOT_SETUP_TOKEN;
  if (token) {
    const status = must(await admin("GET", "/api/v1/auth/status"), "Reading the status");
    if (status.setupRequired) {
      must(
        await admin("POST", "/api/v1/setup", { token, email, password, name: "Ana Novak" }),
        "Setting up",
      );
    }
  }
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");

  // Groups, by name.
  const groups = new Map(
    must(await admin("GET", "/api/v1/groups"), "Listing groups").groups.map((group) => [
      group.name,
      group.id,
    ]),
  );
  for (const name of GROUPS) {
    if (groups.has(name)) continue;
    const made = must(await admin("POST", "/api/v1/groups", { name }), `Making ${name}`);
    groups.set(name, made.id);
  }

  // People, their groups, and their attributes.
  const listed = must(await admin("GET", "/api/v1/users"), "Listing people").users;
  const users = new Map(listed.map((user) => [user.email, user.id]));
  // The administrator's name as it is now: another walkthrough may have changed it.
  const adminName = listed.find((user) => user.email === email)?.name;
  if (!adminName) throw new Error(`${email} is not among the people.`);
  for (const person of PEOPLE) {
    if (users.has(person.email)) continue;
    const created = must(
      await admin("POST", "/api/v1/users", {
        email: person.email,
        name: person.name,
        groupIds: person.groups.map((name) => groups.get(name)),
        ...(person.attributes ? { attributes: person.attributes } : {}),
      }),
      `Adding ${person.name}`,
    );
    users.set(person.email, created.user.id);
    if (!person.accept) continue;
    const linkToken = new URL(created.invitation.url).hash.replace(/^#token=/, "");
    must(
      await client(base)("POST", "/api/v1/auth/link/complete", {
        token: linkToken,
        password: PASSWORD,
      }),
      `Accepting ${person.name}'s invitation`,
    );
  }

  // Grants on the sample data source.
  const source = must(
    await admin("GET", "/api/v1/datasources"),
    "Listing data sources",
  ).datasources.find((each) => each.name === "Sample data");
  if (!source) throw new Error("The sample data source is missing.");
  // Its tables by name, read a part at a time as the app lists them.
  const tables = [];
  for (let cursor = null; ; ) {
    const after = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const part = must(
      await admin("GET", `/api/v1/datasources/${source.id}/table-list?limit=100${after}`),
      "Listing tables",
    );
    tables.push(...part.tables);
    if (part.nextCursor === null) break;
    cursor = part.nextCursor;
  }
  const table = (name) => tables.find((each) => each.name === name)?.id;
  const current = must(
    await admin("GET", `/api/v1/permissions/data/${source.id}`),
    "Reading grants",
  );
  const grant = (groupId, scope, level, extra = {}) => ({
    groupId,
    datasourceId: source.id,
    scope,
    level,
    ...extra,
  });
  must(
    await admin("PUT", `/api/v1/permissions/data/${source.id}`, {
      revision: current.revision,
      grants: [
        grant(EVERYONE, { kind: "source" }, "view"),
        grant(EVERYONE, { kind: "table", tableId: table("customers") }, "none"),
        grant(groups.get("Analysts"), { kind: "source" }, "query", { native: true }),
        grant(groups.get("Support"), { kind: "table", tableId: table("customers") }, "view", {
          rowPolicy: {
            type: "call",
            fn: "=",
            args: [
              { type: "column", name: "country" },
              { type: "attribute", name: "country" },
            ],
          },
        }),
        grant(groups.get("Finance"), { kind: "table", tableId: table("orders") }, "query"),
      ],
    }),
    "Setting data grants",
  );

  // A collection Finance edits, under the top one everyone sees.
  const tree = must(await admin("GET", "/api/v1/collections"), "Listing collections").collections;
  let finance = tree.find((node) => node.name === "Finance reports")?.id;
  if (!finance) {
    finance = must(
      await admin("POST", "/api/v1/collections", { name: "Finance reports", parentId: ROOT }),
      "Making a collection",
    ).id;
  }
  const content = must(await admin("GET", "/api/v1/permissions/content"), "Reading content grants");
  must(
    await admin("PUT", "/api/v1/permissions/content", {
      revision: content.revision,
      grants: [
        { groupId: EVERYONE, collectionId: ROOT, level: "view" },
        { groupId: groups.get("Analysts"), collectionId: ROOT, level: "edit" },
        { groupId: groups.get("Finance"), collectionId: finance, level: "edit" },
      ],
    }),
    "Setting content grants",
  );

  console.log(`export NOVI_WALKTHROUGH_MEMBER_EMAIL=${PEOPLE[0].email}`);
  console.log(`export NOVI_WALKTHROUGH_MEMBER_PASSWORD=${PASSWORD}`);
  console.log(`export NOVI_WALKTHROUGH_LENA=${users.get("lena@example.com")}`);
  console.log(`export NOVI_WALKTHROUGH_SOURCE=${source.id}`);
  console.log(`export NOVI_WALKTHROUGH_ADMIN_NAME=${adminName}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
