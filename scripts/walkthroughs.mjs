#!/usr/bin/env node
// Checks the web app as the server serves it: builds it, starts the server
// on an empty data directory, and runs every walkthrough in
// apps/web/scripts/walkthroughs with --strict on that new installation. The
// dev server sends no content security policy and serves unbuilt code, so
// this is the check that sees what people get. A walkthrough fails on a
// console error or warning, a page error, or any violation of the content
// security policy (screenshot.mjs reports each, with what was refused).
//
//   node scripts/walkthroughs.mjs [options]
//
//   --no-build        use apps/web/dist as it is
//   --themes <list>   light, dark (default: light); each theme gets an
//                     installation of its own, since setting up works once
//   --only <list>     walkthroughs by name; what they need runs first
//   --out <dir>       pictures and logs (default: tmp/walkthroughs)
//   --keep            leave each data directory in place afterwards
//
// It exits with 1 when a walkthrough fails, after running the rest, and
// prints where the failed one's log is. The servers it starts are stopped
// when it ends, however it ends.

import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(ROOT, "apps/web");
const SERVER = join(ROOT, "apps/server");

const ADMIN = { email: "ada@example.com", password: "walkthrough-admin", name: "Ada Admin" };

/** How long one walkthrough or preparation may take, in milliseconds. */
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
/** How long the server, or a program a walkthrough serves, may take to start, in milliseconds. */
const START_TIMEOUT_MS = 60 * 1000;

/**
 * The walkthroughs in the order they run on one installation. `needs` names
 * those whose work one builds on; `prepare` is run first, signed in as the
 * administrator, and the variables it prints are given to the steps;
 * `serve` is a program started before that and kept running until the
 * walkthrough ends (the sign-in walkthrough's test provider), given the
 * server's address, whose printed variables are given to the preparation
 * and the steps once it prints `ready`, or which prints `skip` and why when what it
 * serves is not on this machine (a database server's binary), so the
 * walkthrough is skipped as that engine's tests are; `setsUp` marks the
 * one that creates the administrator through the setup page (it signs in
 * by itself and takes no session).
 */
const WALKTHROUGHS = [
  { name: "foundation", script: "foundation.steps", sizes: "desktop", setsUp: true },
  { name: "question", script: "question.txt", sizes: "desktop", viewportOnly: true },
  { name: "builder", script: "builder.steps", sizes: "desktop", viewportOnly: true },
  { name: "builder-phone", script: "builder-phone.steps", sizes: "phone", viewportOnly: true },
  { name: "builder-keys", script: "builder-keys.steps", sizes: "zoomed", viewportOnly: true },
  {
    name: "dashboard",
    script: "dashboard.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "dashboard-prepare.mjs" },
  },
  {
    name: "dashboard-view",
    script: "dashboard-view.steps",
    sizes: "desktop",
    viewportOnly: true,
    needs: ["dashboard"],
  },
  {
    name: "dashboard-phone",
    script: "dashboard-phone.steps",
    sizes: "phone",
    viewportOnly: true,
    needs: ["dashboard"],
  },
  {
    name: "dashboard-phone-edit",
    script: "dashboard-phone-edit.steps",
    sizes: "phone",
    viewportOnly: true,
    needs: ["dashboard"],
  },
  {
    name: "dashboard-address",
    script: "dashboard-address.steps",
    sizes: "desktop",
    viewportOnly: true,
    needs: ["dashboard"],
  },
  {
    name: "sql",
    script: "sql.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "sql-prepare.mjs" },
  },
  {
    name: "sql-phone",
    script: "sql-phone.steps",
    sizes: "phone",
    viewportOnly: true,
    needs: ["sql"],
  },
  {
    name: "value-axis",
    script: "value-axis.steps",
    sizes: "laptop,phone",
    viewportOnly: true,
    prepare: { script: "value-axis-prepare.mjs" },
  },
  { name: "waterfall", script: "waterfall.steps", sizes: "desktop", viewportOnly: true },
  {
    name: "content",
    script: "content.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "content-prepare.mjs" },
  },
  {
    name: "colleague",
    script: "colleague.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "colleague-prepare.mjs" },
  },
  {
    name: "several",
    script: "several.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "several-prepare.mjs" },
  },
  {
    name: "several-phone",
    script: "several.steps",
    sizes: "phone",
    viewportOnly: true,
    prepare: { script: "several-prepare.mjs" },
  },
  {
    name: "sharing",
    script: "sharing.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "sharing-prepare.mjs" },
  },
  {
    name: "policy-nothing",
    script: "policy-nothing.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "policy-nothing-prepare.mjs" },
  },
  {
    name: "pictures",
    script: "pictures.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "pictures-prepare.mjs" },
  },
  {
    name: "admin-data",
    script: "admin-data.steps",
    sizes: "desktop",
    prepare: { script: "admin-data-prepare.mjs", dataDir: true },
  },
  {
    name: "admin-influxdb",
    script: "admin-influxdb.steps",
    sizes: "desktop",
    serve: { cwd: ROOT, script: "scripts/influxdb-walkthrough-serve.mjs" },
  },
  {
    name: "influxdb-sql",
    script: "influxdb-sql.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve: { cwd: ROOT, script: "scripts/influxdb-walkthrough-serve.mjs" },
    prepare: { script: "influxdb-sql-prepare.mjs" },
  },
  {
    name: "admin-people",
    script: "admin-people.steps",
    sizes: "desktop",
    prepare: { script: "admin-people-prepare.mjs" },
  },
  {
    name: "synced-source",
    script: "synced-source.steps",
    sizes: "desktop,phone",
    serve: { cwd: join(ROOT, "packages/connectors"), script: "test/support/analytics-serve.ts" },
  },
  {
    name: "dynamodb-source",
    script: "dynamodb-source.steps",
    viewportOnly: true,
    sizes: "desktop,phone",
    serve: { cwd: join(ROOT, "packages/connectors"), script: "test/support/dynamodb-serve.ts" },
  },
  {
    name: "agents",
    script: "agents.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "agents-prepare.mjs" },
  },
  {
    name: "agents-phone",
    script: "agents-phone.steps",
    sizes: "phone",
    viewportOnly: true,
    prepare: { script: "agents-prepare.mjs" },
  },
  {
    name: "activity",
    script: "activity.steps",
    sizes: "desktop,phone",
    viewportOnly: true,
    prepare: { script: "activity-prepare.mjs" },
  },
  {
    name: "sign-in",
    script: "sign-in.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve: { cwd: SERVER, script: "test/support/oidc-serve.ts" },
    prepare: { script: "sign-in-prepare.mjs" },
  },
  ...["laptop", "phone"].map((size) => ({
    name: size === "laptop" ? "history" : "history-phone",
    script: "history.steps",
    sizes: size,
    viewportOnly: true,
    prepare: { script: "history-prepare.mjs" },
  })),
  // Last: the data sources they add would be listed on the others' screens.
  {
    name: "combined",
    script: "combined.steps",
    sizes: "desktop,phone",
    viewportOnly: true,
    prepare: { script: "combined-prepare.mjs", dataDir: true },
  },
  {
    name: "large-tables",
    script: "large-tables.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "large-tables-prepare.mjs", dataDir: true },
  },
  {
    name: "large-pivots",
    script: "large-pivots.steps",
    sizes: "desktop,phone",
    viewportOnly: true,
    prepare: { script: "large-tables-prepare.mjs", dataDir: true },
  },
  {
    name: "large-tables-phone",
    script: "large-tables-phone.steps",
    sizes: "phone",
    viewportOnly: true,
    prepare: { script: "large-tables-prepare.mjs", dataDir: true },
  },
  {
    name: "base-map",
    script: "base-map.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve: { cwd: WEB, script: "scripts/walkthroughs/base-map-serve.mjs" },
    prepare: { script: "base-map-prepare.mjs" },
  },
  { name: "tables-in-parts", script: "tables-in-parts.mjs" },
  {
    name: "upload-a-file",
    script: "upload-a-file.steps",
    sizes: "laptop",
    viewportOnly: true,
    prepare: { script: "colleague-prepare.mjs", args: ["--people-only"] },
  },
  {
    name: "upload-small",
    script: "upload-small.steps",
    prepare: { script: "colleague-prepare.mjs", args: ["--people-only"] },
    sizes: "phone,zoomed",
    viewportOnly: true,
  },
  { name: "public-links", script: "public-links.mjs" },
  {
    name: "subscriptions",
    script: "subscriptions.mjs",
    serve: { cwd: SERVER, script: "test/support/smtp-serve.ts" },
  },
  {
    name: "guide-pictures",
    script: "guide-pictures.steps",
    sizes: "guide",
    viewportOnly: true,
    prepare: { script: "guide-pictures-prepare.mjs" },
  },
];

function parseArgs(argv) {
  const options = {
    build: true,
    themes: ["light"],
    only: null,
    out: join(ROOT, "tmp/walkthroughs"),
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-build") options.build = false;
    else if (arg === "--keep") options.keep = true;
    else {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Unknown or incomplete option ${arg}.`);
      if (arg === "--themes") options.themes = list(value, ["light", "dark"], "theme");
      else if (arg === "--only") {
        options.only = list(
          value,
          WALKTHROUGHS.map((each) => each.name),
          "walkthrough",
        );
      } else if (arg === "--out") options.out = resolve(value);
      else throw new Error(`Unknown or incomplete option ${arg}.`);
    }
  }
  return options;
}

function list(value, known, what) {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of names) {
    if (!known.includes(name)) {
      throw new Error(`There is no ${what} named "${name}". There are: ${known.join(", ")}.`);
    }
  }
  if (names.length === 0) throw new Error(`Name at least one ${what}.`);
  return names;
}

/** The walkthroughs to run: those asked for and what they need, in their order. */
function chosen(only) {
  if (only === null) return WALKTHROUGHS;
  const names = new Set(only);
  for (const each of WALKTHROUGHS) {
    if (names.has(each.name)) for (const needed of each.needs ?? []) names.add(needed);
  }
  return WALKTHROUGHS.filter((each) => names.has(each.name));
}

/** Children this process started and has not seen end, to stop when it ends. */
const running = new Set();

/**
 * Runs a command to its end, writing what it prints to `log` when given
 * one. Resolves with its exit code (1 when it ran past `STEP_TIMEOUT_MS`
 * and was stopped) and what it printed on standard output.
 */
function run(command, args, { cwd, env, log }) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    const file = log ? createWriteStream(log) : null;
    let printed = "";
    child.stdout.on("data", (chunk) => {
      printed += chunk;
      file?.write(chunk);
    });
    child.stderr.on("data", (chunk) => file?.write(chunk));
    const late = setTimeout(() => {
      file?.write(`\nStopped: it ran for more than ${STEP_TIMEOUT_MS / 60000} minutes.\n`);
      child.kill();
    }, STEP_TIMEOUT_MS);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(late);
      running.delete(child);
      const finish = () => done({ code: code ?? 1, printed });
      if (file) file.end(finish);
      else finish();
    });
  });
}

/** A port nothing listens on at the moment of asking. */
function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/**
 * Starts the server on an empty data directory. Resolves once it listens,
 * with its address, the token of its setup link, and a way to stop it.
 */
async function startServer(dataDir, log) {
  const port = Number(process.env.NOVI_WALKTHROUGH_PORT) || (await freePort());
  const base = `http://localhost:${port}`;
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: SERVER,
    env: {
      ...process.env,
      NOVI_DATA_DIR: dataDir,
      NOVI_PORT: String(port),
      // The street map walkthrough's tile stand-in takes the first free port from 3186 to 3189.
      NOVI_BASE_MAP_LOOPBACK_HTTP: [3186, 3187, 3188, 3189]
        .flatMap((tiles) => [`127.0.0.1:${tiles}`, `localhost:${tiles}`])
        .join(","),
      NOVI_SITE_URL: base,
      // The sign-in walkthrough's test provider listens on a loopback address over plain http.
      NOVI_SIGN_IN_LOOPBACK_HTTP: "true",
      // So do the synced-source walkthroughs' stand-ins (Azure DevOps, DynamoDB), on ports from 3241 to 3249.
      NOVI_SYNC_LOOPBACK_HTTP: Array.from(
        { length: 9 },
        (_, index) => `127.0.0.1:${3241 + index}`,
      ).join(","),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  const file = createWriteStream(log);
  child.stderr.pipe(file, { end: false });
  const stopped = new Promise((done) => {
    child.on("close", () => {
      running.delete(child);
      file.end(done);
    });
  });
  const stop = () => {
    child.kill();
    return stopped;
  };

  let token = null;
  let pending = "";
  const listening = new Promise((done, fail) => {
    const late = setTimeout(
      () => fail(new Error(`The server did not start within a minute. Its log is ${log}.`)),
      START_TIMEOUT_MS,
    );
    child.on("close", () => {
      clearTimeout(late);
      fail(new Error(`The server stopped while starting. Its log is ${log}.`));
    });
    child.stdout.on("data", (chunk) => {
      file.write(chunk);
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const entry = parsed(line);
        if (typeof entry?.setupUrl === "string") {
          token = new URL(entry.setupUrl).hash.replace(/^#token=/, "");
        }
        if (typeof entry?.msg === "string" && entry.msg.startsWith("Novi is listening")) {
          clearTimeout(late);
          done();
        }
      }
    });
  });
  try {
    await listening;
  } catch (error) {
    await stop();
    throw error;
  }
  if (token === null) {
    await stop();
    throw new Error(`The server logged no setup link. Its log is ${log}.`);
  }
  return { base, token, stop };
}

function parsed(line) {
  try {
    const value = JSON.parse(line);
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Starts a program a walkthrough needs running (`serve`), given the server's
 * address. Resolves once it prints `ready`, with the variables it printed
 * before and a way to stop it; rejects when it ends or takes too long first.
 */
function startServing(serve, base, env, log) {
  const child = spawn(process.execPath, [serve.script, "--base", base], {
    cwd: serve.cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.add(child);
  const file = createWriteStream(log);
  child.stderr.pipe(file, { end: false });
  const stopped = new Promise((done) => {
    child.on("close", () => {
      running.delete(child);
      file.end(done);
    });
  });
  const stop = () => {
    child.kill();
    return stopped;
  };
  let printed = "";
  return new Promise((done, fail) => {
    const late = setTimeout(() => {
      void stop().then(() =>
        fail(new Error(`It did not start within a minute. Its log is ${log}.`)),
      );
    }, START_TIMEOUT_MS);
    child.on("close", () => {
      clearTimeout(late);
      fail(new Error(`It stopped while starting. Its log is ${log}.`));
    });
    child.stdout.on("data", (chunk) => {
      file.write(chunk);
      printed += chunk;
      if (/^ready$/m.test(printed)) {
        clearTimeout(late);
        done({ variables: exported(printed), stop });
      }
      const skip = /^skip (.*)$/m.exec(printed);
      if (skip) {
        clearTimeout(late);
        done({ variables: {}, skipped: skip[1], stop });
      }
    });
  });
}

/** Creates the administrator through the API, where no walkthrough does it through the page. */
async function setUp(base, token) {
  const response = await fetch(`${base}/api/v1/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, "X-Novi-Request": "1" },
    body: JSON.stringify({ token, ...ADMIN }),
  });
  if (!response.ok) throw new Error(`Setting up failed: ${response.status}`);
}

/** Waits until the sample data's tables are read: a preparation saves questions on them at once. */
async function sampleRead(base) {
  const { email, password } = ADMIN;
  const signedIn = await fetch(`${base}/api/v1/auth/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, "X-Novi-Request": "1" },
    body: JSON.stringify({ email, password }),
  });
  if (!signedIn.ok) throw new Error(`Signing in failed: ${signedIn.status}`);
  const cookies = signedIn.headers.getSetCookie().map((line) => line.split(";")[0]);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const read = await fetch(`${base}/api/v1/datasources`, {
      headers: { Cookie: cookies.join("; ") },
    });
    if (!read.ok) throw new Error(`Reading the data sources failed: ${read.status}`);
    const { datasources } = await read.json();
    const sample = datasources.find((source) => source.name === "Sample data");
    if (sample === undefined) throw new Error("The new installation has no Sample data.");
    if (sample.sync.lastSyncedAt) return;
    if (Date.now() > deadline) throw new Error("Sample data was not read within a minute.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The variables a preparation printed as `export NAME=value` lines. */
function exported(printed) {
  const variables = {};
  for (const line of printed.split("\n")) {
    const match = /^export (\w+)=(.*)$/.exec(line);
    if (match) variables[match[1]] = match[2];
  }
  return variables;
}

/** The last lines of a log, for saying why something failed. */
function tail(path, count = 12) {
  try {
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    return lines
      .slice(-count)
      .map((line) => `      ${line}`)
      .join("\n");
  } catch {
    return "";
  }
}

/** Runs the chosen walkthroughs on one new installation; returns each one's outcome. */
async function installation(theme, walkthroughs, options) {
  const out = join(options.out, theme);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const dataDir = join(out, "data");
  const server = await startServer(dataDir, join(out, "server.log"));
  const session = {
    NOVI_WALKTHROUGH_THEME: theme,
    NOVI_SCREENSHOT_EMAIL: ADMIN.email,
    NOVI_SCREENSHOT_PASSWORD: ADMIN.password,
  };
  const outcomes = [];
  try {
    if (!walkthroughs.some((each) => each.setsUp)) {
      await setUp(server.base, server.token);
      await sampleRead(server.base);
    }
    const failed = new Set();
    for (const each of walkthroughs) {
      const log = join(out, `${each.name}.log`);
      const started = Date.now();
      const outcome = (ok, why) => {
        if (!ok) failed.add(each.name);
        const seconds = Math.round((Date.now() - started) / 1000);
        outcomes.push({ name: each.name, theme, ok, why, log, seconds });
        const mark = ok ? "ok    " : "FAILED";
        console.log(`${mark}  ${each.name} (${theme})  ${seconds} s${why ? `  ${why}` : ""}`);
        if (!ok) console.log(tail(log));
      };
      const missing = (each.needs ?? []).find((name) => failed.has(name));
      if (missing !== undefined) {
        outcome(false, `not run: ${missing} failed`);
        continue;
      }
      let variables = {};
      let served = null;
      if (each.serve) {
        try {
          served = await startServing(
            each.serve,
            server.base,
            session,
            join(out, `${each.name}-serve.log`),
          );
          variables = { ...served.variables };
          if (served.skipped !== undefined) {
            await served.stop();
            outcomes.push({
              name: each.name,
              theme,
              ok: true,
              skipped: served.skipped,
              log,
              seconds: 0,
            });
            console.log(`skipped ${each.name} (${theme})  ${served.skipped}`);
            continue;
          }
        } catch (error) {
          outcomes.push({ name: each.name, theme, ok: false, log, seconds: 0 });
          failed.add(each.name);
          console.log(`FAILED  ${each.name} (${theme})  what it serves did not start`);
          console.log(`      ${error instanceof Error ? error.message : error}`);
          continue;
        }
      }
      try {
        if (each.prepare) {
          const prepared = await run(
            process.execPath,
            [
              join("scripts/walkthroughs", each.prepare.script),
              "--base",
              server.base,
              ...(each.prepare.args ?? []),
              ...(each.prepare.dataDir ? ["--data-dir", dataDir] : []),
            ],
            {
              cwd: WEB,
              env: { ...session, ...variables },
              log: join(out, `${each.name}-prepare.log`),
            },
          );
          if (prepared.code !== 0) {
            outcomes.push({ name: each.name, theme, ok: false, log, seconds: 0 });
            failed.add(each.name);
            console.log(`FAILED  ${each.name} (${theme})  its preparation failed`);
            console.log(tail(join(out, `${each.name}-prepare.log`)));
            continue;
          }
          variables = { ...variables, ...exported(prepared.printed) };
        }
        const env = each.setsUp
          ? {
              NOVI_WALKTHROUGH_SETUP_TOKEN: server.token,
              NOVI_WALKTHROUGH_EMAIL: ADMIN.email,
              NOVI_WALKTHROUGH_PASSWORD: ADMIN.password,
              NOVI_SCREENSHOT_EMAIL: "",
              NOVI_SCREENSHOT_PASSWORD: "",
              NOVI_SCREENSHOT_SETUP_TOKEN: "",
            }
          : { ...session, ...variables, NOVI_SCREENSHOT_SETUP_TOKEN: "" };
        const walked = await run(
          process.execPath,
          each.script.endsWith(".mjs")
            ? [
                join("scripts/walkthroughs", each.script),
                "--base",
                server.base,
                "--themes",
                theme,
                "--strict",
                "--data-dir",
                dataDir,
                "--out",
                join(out, each.name),
              ]
            : [
                "scripts/screenshot.mjs",
                "--base",
                server.base,
                "--sizes",
                each.sizes,
                "--themes",
                theme,
                "--strict",
                ...(each.viewportOnly ? ["--viewport-only"] : []),
                "--out",
                join(out, each.name),
                "--script",
                join("scripts/walkthroughs", each.script),
              ],
          { cwd: WEB, env, log },
        );
        outcome(walked.code === 0);
        if (each.setsUp && walked.code === 0) await sampleRead(server.base);
      } finally {
        await served?.stop();
      }
    }
  } finally {
    await server.stop();
    if (!options.keep) rmSync(dataDir, { recursive: true, force: true });
  }
  return outcomes;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const walkthroughs = chosen(options.only);
  if (options.build) {
    console.log("Building the web app.");
    mkdirSync(options.out, { recursive: true });
    const log = join(options.out, "build.log");
    const built = await run("pnpm", ["build"], { cwd: ROOT, env: {}, log });
    if (built.code !== 0) {
      console.log(tail(log, 30));
      throw new Error(`The build failed. Its log is ${log}.`);
    }
  }
  const outcomes = [];
  for (const theme of options.themes) {
    outcomes.push(...(await installation(theme, walkthroughs, options)));
  }
  const failed = outcomes.filter((each) => !each.ok);
  const skipped = outcomes.filter((each) => each.skipped !== undefined);
  if (failed.length === 0) {
    const besides = skipped.length > 0 ? `, ${skipped.length} skipped` : "";
    console.log(`Every walkthrough passed${besides}. Pictures and logs are in ${options.out}.`);
    return;
  }
  console.log(`${failed.length} of ${outcomes.length} failed:`);
  for (const each of failed) console.log(`  ${each.name} (${each.theme}): ${each.log}`);
  process.exitCode = 1;
}

function stopAll() {
  for (const child of running) child.kill();
}

process.on("SIGINT", () => {
  stopAll();
  process.exit(130);
});
process.on("SIGTERM", () => {
  stopAll();
  process.exit(143);
});

main().catch((error) => {
  stopAll();
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
