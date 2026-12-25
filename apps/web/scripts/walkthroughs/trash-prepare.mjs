#!/usr/bin/env node
// Prepares a running Novi for trash.steps: in the trash, a question that is
// on a dashboard that stays, a question another one is built on, a dashboard
// with a long name, and a collection holding a dashboard and three questions,
// one of them put there before it; and someone deactivated who has a
// dashboard of their own. Prints what the steps need as
// `export NAME=value` lines.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/trash-prepare.mjs --base <url>
//
// Each run makes things under names of its own, since the steps delete them.

const ROOT = "00000000-0000-7000-8000-000000000010";
const PASSWORD = "walkthrough-leaving";
/** How long the sample data's tables may take to be read, in milliseconds. */
const SAMPLE_MS = 30_000;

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
    const json = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
    return json;
  };
}

async function main() {
  const { base } = parseArgs(process.argv.slice(2));
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const admin = client(base);
  await admin("POST", "auth/sign-in", { email, password });
  const run = crypto.randomUUID().slice(0, 6);

  // On a new installation its tables are still being read.
  const until = Date.now() + SAMPLE_MS;
  const readSample = async () =>
    (await admin("GET", "datasources")).datasources.find((source) => source.name === "Sample data");
  let sample = await readSample();
  while (sample && sample.sync.status !== "ok" && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    sample = await readSample();
  }
  if (!sample) throw new Error("There is no sample data: start on a new data directory.");
  const orders = {
    type: "structured",
    version: 1,
    datasourceId: sample.id,
    source: { type: "table", schema: null, table: "orders" },
    stages: [{}],
  };
  const question = (name, collectionId, query = orders) =>
    admin("POST", "questions", { name, collectionId, query });
  const trash = (kind, thing) =>
    admin("POST", `${kind}/${thing.id}/trash`, { revision: thing.revision });

  const shown = await question(`Returns ${run}`, ROOT);
  const board = await admin("POST", "dashboards", {
    name: `Team board ${run}`,
    collectionId: ROOT,
  });
  await admin("PUT", `dashboards/${board.id}`, {
    revision: board.revision,
    name: board.name,
    description: null,
    parameters: [],
    tabs: [],
    questions: [],
    cards: [
      {
        id: crypto.randomUUID(),
        kind: "question",
        questionId: shown.id,
        x: 0,
        y: 0,
        w: 12,
        h: 8,
        tabId: null,
        wiring: [],
      },
    ],
  });
  await trash("questions", shown);

  const needed = await question(`All orders ${run}`, ROOT);
  await question(`Orders by month ${run}`, ROOT, {
    ...orders,
    source: { type: "question", questionId: needed.id },
  });
  await trash("questions", needed);

  await trash(
    "dashboards",
    await admin("POST", "dashboards", {
      name: `Weekly orders by region and sales channel ${run}`,
      collectionId: ROOT,
    }),
  );

  const old = await admin("POST", "collections", { name: `Old reports ${run}`, parentId: ROOT });
  await question(`Old orders ${run}`, old.id);
  await question(`Older orders ${run}`, old.id);
  await admin("POST", "dashboards", { name: `Old board ${run}`, collectionId: old.id });
  await trash("questions", await question(`Oldest orders ${run}`, old.id));
  await trash("collections", old);

  const person = { name: `Lea Leaving ${run}`, email: `lea.${run}@example.com` };
  const made = await admin("POST", "users", person);
  const lea = client(base);
  await client(base)("POST", "auth/link/complete", {
    token: new URL(made.invitation.url).hash.replace(/^#token=/, ""),
    password: PASSWORD,
  });
  await lea("POST", "auth/sign-in", { email: person.email, password: PASSWORD });
  const { user } = await lea("GET", "me");
  await lea("POST", "dashboards", {
    name: `Lea's plans ${run}`,
    collectionId: user.personalCollectionId,
  });
  const { revision } = await admin("GET", `users/${user.id}`);
  await admin("PATCH", `users/${user.id}`, { revision, active: false });

  console.log(`export TRASH_RUN=${run}
export TRASH_QUESTION=${shown.id}
export TRASH_BOARD=${board.id}
export TRASH_PERSON=${user.id}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
