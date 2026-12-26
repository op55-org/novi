#!/usr/bin/env node
// Prepares a running Novi for content.steps: a collection of sixty
// questions, more than one part of a list. Prints its id as an
// `export NAME=value` line.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/content-prepare.mjs --base <url>
//
//   --base <url>   the running app, as the browser opens it

const ROOT = "00000000-0000-7000-8000-000000000010";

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

/** Sends one request with the headers a change needs; returns the JSON answer or throws. */
async function send(base, cookie, method, path, body) {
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
  const json = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
  return { json, response };
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const signIn = await send(base, null, "POST", "/api/v1/auth/sign-in", { email, password });
  const cookie = signIn.response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const api = (method, path, body) =>
    send(base, cookie, method, path, body).then((answer) => answer.json);

  const sources = (await api("GET", "/api/v1/datasources")).datasources;
  const sample = sources.find((source) => source.name === "Sample data") ?? sources[0];
  if (!sample)
    throw new Error("There is no data source: start the server on a new data directory.");
  const orders = {
    type: "structured",
    version: 1,
    datasourceId: sample.id,
    source: { type: "table", schema: null, table: "orders" },
    stages: [{}],
  };

  const archive = await api("POST", "/api/v1/collections", { name: "Archive", parentId: ROOT });
  for (let index = 1; index <= 60; index++) {
    await api("POST", "/api/v1/questions", {
      name: `Old report ${String(index).padStart(2, "0")}`,
      collectionId: archive.id,
      query: orders,
    });
  }

  console.log(`export CONTENT_ARCHIVE=${archive.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
