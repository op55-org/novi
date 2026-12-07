#!/usr/bin/env node
// Prepares a running Novi for the sign-in walkthrough (sign-in.steps): a
// Sales group, a Sales reports collection only Sales may see, and someone
// at another domain whom no provider joins, so requiring single sign-on
// has someone to warn about. The test provider the walkthrough signs in
// through is started by scripts/walkthroughs.mjs (apps/server's
// test/support/oidc-serve.ts), not here.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/sign-in-prepare.mjs --base <url>
//
// It prints the environment variables the steps file reads. Running it
// again keeps what an earlier run added and sets the grants again.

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
  const sales =
    groups.find((group) => group.name === "Sales")?.id ??
    must(await admin("POST", "/api/v1/groups", { name: "Sales" }), "Making Sales").id;

  const people = must(await admin("GET", "/api/v1/users"), "Listing people").users;
  if (!people.some((person) => person.email === "pat@partner.example.org")) {
    must(
      await admin("POST", "/api/v1/users", { email: "pat@partner.example.org", name: "Pat Lee" }),
      "Adding Pat Lee",
    );
  }

  const tree = must(await admin("GET", "/api/v1/collections"), "Listing collections").collections;
  const reports =
    tree.find((node) => node.name === "Sales reports")?.id ??
    must(
      await admin("POST", "/api/v1/collections", { name: "Sales reports", parentId: ROOT }),
      "Making Sales reports",
    ).id;
  const content = must(await admin("GET", "/api/v1/permissions/content"), "Reading content grants");
  const others = content.grants.filter((grant) => grant.collectionId !== reports);
  must(
    await admin("PUT", "/api/v1/permissions/content", {
      revision: content.revision,
      grants: [
        ...others,
        { groupId: EVERYONE, collectionId: reports, level: "none" },
        { groupId: sales, collectionId: reports, level: "view" },
      ],
    }),
    "Setting content grants",
  );

  console.log(`export NOVI_WALKTHROUGH_SALES_REPORTS=${reports}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
