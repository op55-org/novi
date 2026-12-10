#!/usr/bin/env node
// Prepares a running Novi for activity.steps: someone invited who accepts,
// a group they are added to, and their signing in and out, so the Activity
// page has events of several kinds and people to show.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/activity-prepare.mjs --base <url>
//
// It prints the person's name as `export ACTIVITY_PERSON=...` (it holds a
// blank: quote it in a shell). Running it
// again keeps the person and the group and signs them in and out again.

const PERSON = { email: "petra@example.com", name: "Petra Kovač", password: "walkthrough-petra" };
const GROUP = "Reviewers";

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

  const listed = must(await admin("GET", "/api/v1/users?q=petra"), "Finding Petra").users;
  let id = listed.find((user) => user.email === PERSON.email)?.id;
  if (id === undefined) {
    const created = must(
      await admin("POST", "/api/v1/users", { email: PERSON.email, name: PERSON.name }),
      "Inviting Petra",
    );
    id = created.user.id;
    const token = new URL(created.invitation.url).hash.replace(/^#token=/, "");
    must(
      await client(base)("POST", "/api/v1/auth/link/complete", {
        token,
        password: PERSON.password,
      }),
      "Accepting Petra's invitation",
    );
  }

  const groups = must(await admin("GET", "/api/v1/groups"), "Listing groups").groups;
  let group = groups.find((each) => each.name === GROUP)?.id;
  if (group === undefined) {
    group = must(await admin("POST", "/api/v1/groups", { name: GROUP }), "Making a group").id;
    must(await admin("PUT", `/api/v1/groups/${group}/members/${id}`), "Adding Petra to the group");
  }

  const petra = client(base);
  must(
    await petra("POST", "/api/v1/auth/sign-in", { email: PERSON.email, password: PERSON.password }),
    "Signing Petra in",
  );
  must(await petra("POST", "/api/v1/auth/sign-out"), "Signing Petra out");

  // Unquoted: the walkthroughs read each line's value as it is.
  console.log(`export ACTIVITY_PERSON=${PERSON.name}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
