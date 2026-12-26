#!/usr/bin/env node
// Prepares a running Novi for the walkthrough of filling a dashboard with
// several saved questions at once (several.steps): Dana, who is not an
// administrator, and three questions Dana saved before, in Dana's own
// collection. Prints Dana's account as `export NAME=value` lines for the
// steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/several-prepare.mjs --base <url>
//
// Running it again keeps Dana and the questions, and puts back in Dana's
// own collection any of them a run before shared, so each run starts from
// questions only Dana can open.

const PASSWORD = "walkthrough-several";
const PERSON = { email: "dana@example.com", name: "Dana Builder" };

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

const column = (name) => ({ type: "column", name });
const call = (fn, args, options) =>
  options ? { type: "call", fn, args, options } : { type: "call", fn, args };

/** Dana's earlier questions on the sample orders, each with a time to filter by. */
function questions(datasourceId) {
  const query = (stage) => ({
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: null, table: "orders" },
    stages: [stage],
  });
  const month = {
    name: "created_at",
    expr: call("time-bucket", [column("created_at")], { unit: "month" }),
  };
  return [
    {
      name: "Monthly sales",
      query: query({
        breakouts: [month],
        aggregations: [{ name: "sum", expr: call("sum", [column("total")]) }],
      }),
      visualization: { type: "bar", settings: {} },
    },
    {
      name: "Order count",
      query: query({ aggregations: [{ name: "count", expr: call("count", []) }] }),
      visualization: { type: "number", settings: {} },
    },
    {
      name: "Average order",
      query: query({ aggregations: [{ name: "avg", expr: call("avg", [column("total")]) }] }),
      visualization: { type: "number", settings: {} },
    },
  ];
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const admin = client(base);
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");

  const listed = must(await admin("GET", "/api/v1/users"), "Listing people").users;
  if (!listed.some((user) => user.email === PERSON.email)) {
    const created = must(
      await admin("POST", "/api/v1/users", { email: PERSON.email, name: PERSON.name }),
      `Adding ${PERSON.name}`,
    );
    const token = new URL(created.invitation.url).hash.replace(/^#token=/, "");
    must(
      await client(base)("POST", "/api/v1/auth/link/complete", { token, password: PASSWORD }),
      `Accepting ${PERSON.name}'s invitation`,
    );
  }
  console.log(`export SEVERAL_EMAIL=${PERSON.email}`);
  console.log(`export SEVERAL_PASSWORD=${PASSWORD}`);

  const dana = client(base);
  must(
    await dana("POST", "/api/v1/auth/sign-in", { email: PERSON.email, password: PASSWORD }),
    "Signing in as Dana",
  );
  const me = must(await dana("GET", "/api/v1/me"), "Reading Dana");
  const collectionId = me.user.personalCollectionId;
  const sources = must(await dana("GET", "/api/v1/datasources"), "Listing data").datasources;
  const sample = sources.find((source) => source.name === "Sample data") ?? sources[0];
  if (!sample)
    throw new Error("There is no data source: start the server on a new data directory.");
  for (const question of questions(sample.id)) {
    const named = must(
      await dana(
        "GET",
        `/api/v1/search?q=${encodeURIComponent(question.name)}&type=question&limit=50`,
      ),
      `Looking for ${question.name}`,
    ).items.filter((item) => item.type === "question" && item.name === question.name);
    // Others may have made one of the same name.
    let found;
    for (const item of named) {
      const saved = must(await dana("GET", `/api/v1/questions/${item.id}`), "Reading it");
      if (saved.createdBy?.id === me.user.id) found ??= saved;
    }
    if (!found) {
      must(
        await dana("POST", "/api/v1/questions", { ...question, collectionId }),
        `Saving ${question.name}`,
      );
    } else if (found.collectionId !== collectionId) {
      must(
        await dana("POST", `/api/v1/questions/${found.id}/move`, {
          revision: found.revision,
          collectionId,
        }),
        `Putting ${question.name} back in Dana's own collection`,
      );
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
