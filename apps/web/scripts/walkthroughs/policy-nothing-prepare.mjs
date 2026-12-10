#!/usr/bin/env node
// Prepares a running Novi for policy-nothing.steps: a Sales group, and the
// sample data's grants as a new installation has them (Everyone builds
// questions on it), with nothing of Sales's own.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/policy-nothing-prepare.mjs --base <url>
//
// Running it again keeps the group and sets the grants again.

const EVERYONE = "00000000-0000-7000-8000-000000000001";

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
  const groups = must(await admin("GET", "/api/v1/groups"), "Listing groups").groups;
  if (!groups.some((group) => group.name === "Sales")) {
    must(await admin("POST", "/api/v1/groups", { name: "Sales" }), "Making Sales");
  }
  const sources = must(await admin("GET", "/api/v1/datasources"), "Listing data").datasources;
  const sample = sources.find((source) => source.name === "Sample data");
  if (!sample)
    throw new Error("There is no sample data: start the server on a new data directory.");
  const held = must(
    await admin("GET", `/api/v1/permissions/data/${sample.id}`),
    "Reading the sample data's grants",
  );
  must(
    await admin("PUT", `/api/v1/permissions/data/${sample.id}`, {
      revision: held.revision,
      grants: [
        {
          groupId: EVERYONE,
          datasourceId: sample.id,
          scope: { kind: "source" },
          level: "query",
        },
      ],
    }),
    "Setting the sample data's grants",
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
