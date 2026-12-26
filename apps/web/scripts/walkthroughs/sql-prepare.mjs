#!/usr/bin/env node
// Prepares a running Novi, as a new installation leaves it, for the SQL
// walkthrough (sql.steps): a SQL question on the sample data, in the
// administrator's own collection, one of whose amounts the database answers
// as an infinity. Prints it as an `export NAME=value` line for the steps.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/sql-prepare.mjs --base <url>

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
  must(await admin("POST", "/api/v1/auth/sign-in", { email, password }), "Signing in");

  const sample = must(
    await admin("GET", "/api/v1/datasources"),
    "Listing data sources",
  ).datasources.find((source) => source.name === "Sample data");
  if (!sample)
    throw new Error("There is no Sample data: start the server on a new data directory.");
  const self = must(await admin("GET", "/api/v1/me"), "Reading the administrator");
  // A number no double holds: the database answers an infinity, which arrives as missing.
  const infinite = must(
    await admin("POST", "/api/v1/questions", {
      name: "Amounts by region",
      collectionId: self.user.personalCollectionId,
      query: {
        type: "native",
        version: 1,
        datasourceId: sample.id,
        language: "sql",
        text: "SELECT 'North' AS region, 9e999 AS amount UNION ALL SELECT 'South', 12.5",
        tags: [],
      },
    }),
    "Saving a question with an infinite amount",
  );
  console.log(`export NOT_FINITE_QUESTION=${infinite.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
