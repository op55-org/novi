#!/usr/bin/env node
// Prepares a running Novi for the data administration walkthrough
// (admin-data.steps): writes two CSV files a DuckDB data source can read
// into the data directory's `files` folder, and adds a person who is not an
// administrator, for the "no access" screens.
//
//   NOVI_SCREENSHOT_EMAIL=... NOVI_SCREENSHOT_PASSWORD=... \
//     node scripts/walkthroughs/admin-data-prepare.mjs --base <url> --data-dir <dir>
//
//   --base <url>       the running app, as the browser opens it
//   --data-dir <dir>   the server's NOVI_DATA_DIR
//
// It prints the environment variables the steps file reads. Running it again
// rewrites the files and keeps the person already added.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const MEMBER_EMAIL = "member@example.com";
const MEMBER_PASSWORD = "walkthrough-member";

function parseArgs(argv) {
  const options = { base: null, dataDir: null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--base" && value) options.base = value.replace(/\/$/, "");
    else if (argv[i] === "--data-dir" && value) options.dataDir = resolve(value);
    else throw new Error(`Unknown or incomplete option ${argv[i]}.`);
    i++;
  }
  if (!options.base || !options.dataDir) throw new Error("Give --base and --data-dir.");
  return options;
}

/** A small, repeatable shop: the same rows on every run. */
function writeFiles(folder) {
  let seed = 7;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = (list) => list[Math.floor(random() * list.length)];
  const countries = ["Montenegro", "Croatia", "Italy", "Slovenia", "Austria", "Greece"];
  const day = (start, days) => new Date(Date.parse(start) + days * 86_400_000);
  const customers = ["customer_id,full_name,email,country,signed_up_on"];
  for (let id = 1; id <= 240; id++) {
    const signedUp = day("2024-01-01T00:00:00Z", Math.floor(random() * 700));
    customers.push(
      `${id},Customer ${id},customer${id}@example.com,${pick(countries)},${signedUp.toISOString().slice(0, 10)}`,
    );
  }
  const orders = ["order_id,customer_id,status,amount_eur,ordered_at"];
  for (let id = 1; id <= 2000; id++) {
    const at = new Date(
      Date.parse("2025-01-01T00:00:00Z") + Math.floor(random() * 330 * 86_400_000),
    );
    const amount = (500 + Math.floor(random() * 24_500)) / 100;
    orders.push(
      `${id},${1 + Math.floor(random() * 240)},${pick(["paid", "refunded", "pending"])},${amount.toFixed(2)},${at.toISOString().slice(0, 19).replace("T", " ")}`,
    );
  }
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "customers.csv"), `${customers.join("\n")}\n`);
  writeFileSync(join(folder, "orders.csv"), `${orders.join("\n")}\n`);
}

/** Sends one request to the API with the headers a change needs; returns the JSON answer. */
async function send(base, path, body, cookie) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Novi-Request": "1",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  return { response, json };
}

async function addMember(base) {
  const email = process.env.NOVI_SCREENSHOT_EMAIL;
  const password = process.env.NOVI_SCREENSHOT_PASSWORD;
  if (!email || !password)
    throw new Error("Set NOVI_SCREENSHOT_EMAIL and NOVI_SCREENSHOT_PASSWORD.");
  const signIn = await send(base, "/api/v1/auth/sign-in", { email, password });
  if (!signIn.response.ok) throw new Error(`Signing in failed: ${JSON.stringify(signIn.json)}`);
  const cookie = signIn.response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const created = await send(
    base,
    "/api/v1/users",
    // The person the people walkthrough also prepares, by the same name, so both run on one installation.
    { email: MEMBER_EMAIL, name: "Mia Horvat" },
    cookie,
  );
  if (created.response.status === 409) return; // Added by an earlier run.
  if (!created.response.ok)
    throw new Error(`Adding a person failed: ${JSON.stringify(created.json)}`);
  const token = new URL(created.json.invitation.url).hash.replace(/^#token=/, "");
  const accepted = await send(base, "/api/v1/auth/link/complete", {
    token,
    password: MEMBER_PASSWORD,
  });
  if (!accepted.response.ok)
    throw new Error(`Accepting the invitation failed: ${JSON.stringify(accepted.json)}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const folder = join(options.dataDir, "files", "walkthrough");
  writeFiles(folder);
  await addMember(options.base);
  console.log(`export NOVI_WALKTHROUGH_FILES=${folder}`);
  console.log(`export NOVI_WALKTHROUGH_MEMBER_EMAIL=${MEMBER_EMAIL}`);
  console.log(`export NOVI_WALKTHROUGH_MEMBER_PASSWORD=${MEMBER_PASSWORD}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
