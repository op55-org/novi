#!/usr/bin/env node
// Prepares a running Novi for content.steps: a dashboard to build a question
// for, a collection of sixty questions (more than one part of a list), and,
// inside Finance (which Everyone may not see), a collection everyone may,
// with a person who is in no group to look at it. Prints the ids and the
// person's sign-in as `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/content-prepare.mjs --base <url>
//
//   --base <url>   the running app, as the browser opens it

const READER = { email: "rita@example.com", name: "Rita Reader", password: "walkthrough-reader" };
const EVERYONE = "00000000-0000-7000-8000-000000000001";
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

  const dashboard = await api("POST", "/api/v1/dashboards", {
    name: "Weekly numbers",
    collectionId: ROOT,
  });

  const archive = await api("POST", "/api/v1/collections", { name: "Archive", parentId: ROOT });
  for (let index = 1; index <= 60; index++) {
    await api("POST", "/api/v1/questions", {
      name: `Old report ${String(index).padStart(2, "0")}`,
      collectionId: archive.id,
      query: orders,
    });
  }

  const finance = await api("POST", "/api/v1/collections", { name: "Finance", parentId: ROOT });
  const books = await api("POST", "/api/v1/collections", {
    name: "Open books",
    parentId: finance.id,
  });
  const content = await api("GET", "/api/v1/permissions/content");
  await api("PUT", "/api/v1/permissions/content", {
    revision: content.revision,
    grants: [
      ...content.grants,
      { groupId: EVERYONE, collectionId: finance.id, level: "none" },
      { groupId: EVERYONE, collectionId: books.id, level: "view" },
    ],
  });

  const invited = await api("POST", "/api/v1/users", { email: READER.email, name: READER.name });
  const token = new URL(invited.invitation.url).hash.replace(/^#token=/, "");
  await send(base, null, "POST", "/api/v1/auth/link/complete", {
    token,
    password: READER.password,
  });

  console.log(`export CONTENT_DASHBOARD=${dashboard.id}`);
  console.log(`export CONTENT_ARCHIVE=${archive.id}`);
  console.log(`export CONTENT_OPEN_BOOKS=${books.id}`);
  console.log(`export CONTENT_READER=${READER.email}::${READER.password}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
