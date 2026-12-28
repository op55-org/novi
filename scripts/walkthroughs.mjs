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
//   --shipped         serve from the folder the image ships (pnpm build:server),
//                     bundled, not from the source: GitHub walks this. The
//                     source is started once, to see that it serves the app
//   --no-build        use apps/web/dist as it is, and with --shipped dist too
//   --themes <list>   light, dark: walks in each what is worth walking in it.
//                     Without it, a walkthrough is walked in light, and in
//                     dark too only where what it checks differs there. Each
//                     theme gets an installation of its own, since setting
//                     up works once
//   --together        walk the themes named at the same time, not one after
//                     the other
//   --lanes <n>       installations a theme's walkthroughs are divided over,
//                     each with a server and a browser of its own, walked at
//                     the same time (default: 4); what needs another
//                     walkthrough runs after it on the same one
//   --only <list>     walkthroughs by name; what they need runs first
//   --out <dir>       pictures and logs (default: tmp/walkthroughs)
//   --keep            leave each data directory in place afterwards
//
// It exits with 1 when a walkthrough fails, after running the rest, and
// prints where the failed one's log is. The servers it starts are stopped
// when it ends, however it ends.
//
// A walkthrough that needs Novi started its own way (other settings, or
// started again on the data it has) runs servers of its own beside the one
// it is given, by apps/web/scripts/servers.mjs.

import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ADMIN,
  freePort,
  running,
  SERVER,
  START_TIMEOUT_MS,
  setUp,
  startNovi,
  startServer,
  stopAll,
  stopWhenEnding,
} from "../apps/web/scripts/servers.mjs";
import { buildShipped, buildWebApp, ROOT, run, SHIPPED, tail, WEB } from "./served-app.mjs";

/** Where an engine or a kind of synced source lists the walkthroughs of its own, a file for each. */
const SOURCES = join(WEB, "scripts/walkthroughs/sources");

/**
 * The walkthroughs in the order they run on one installation. `needs` names
 * those whose work one builds on; `prepare` is run first, signed in as the
 * administrator, and the variables it prints are given to the steps;
 * `serve` is a program started before that and kept running until the
 * walkthrough ends (the sign-in walkthroughs' test providers and directory), given the
 * server's address, whose printed variables are given to the preparation
 * and the steps once it prints `ready`, or which prints `skip` and why when what it
 * serves is not on this machine (a database server's binary), so the
 * walkthrough is skipped as that engine's tests are; `long` marks one that
 * takes minutes, which starts before the short ones; `setsUp` marks the
 * one that creates the administrator through the setup page (it signs in
 * by itself and takes no session); `themes` names the themes one is worth
 * walking in, where what it checks is not the same in both, or matters in
 * one alone (`walkedIn`). A walkthrough of one engine or one kind of synced
 * source is listed in a file of its own (`withSources`).
 */
const WALKTHROUGHS = [
  { name: "foundation", script: "foundation.steps", sizes: "desktop", setsUp: true },
  { name: "question", long: true, script: "question.txt", sizes: "desktop", viewportOnly: true },
  { name: "builder", script: "builder.steps", sizes: "desktop", viewportOnly: true },
  { name: "builder-narrow", script: "builder-narrow.steps", sizes: "narrow", viewportOnly: true },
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
    name: "dashboard-full-screen",
    script: "dashboard-full-screen.steps",
    sizes: "desktop,phone",
    viewportOnly: true,
    needs: ["dashboard"],
  },
  {
    name: "dashboard-phone",
    script: "dashboard-phone.steps",
    sizes: "phone,small",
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
    name: "value-axis",
    script: "value-axis.steps",
    sizes: "laptop,phone",
    viewportOnly: true,
    prepare: { script: "value-axis-prepare.mjs" },
  },
  { name: "waterfall", script: "waterfall.steps", sizes: "desktop", viewportOnly: true },
  {
    name: "automatic-units",
    script: "automatic-units.steps",
    sizes: "desktop",
    viewportOnly: true,
  },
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
    name: "admin-people",
    script: "admin-people.steps",
    sizes: "desktop",
    prepare: { script: "admin-people-prepare.mjs" },
  },
  {
    name: "agents",
    script: "agents.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "agents-prepare.mjs" },
  },
  {
    name: "agents-connect",
    script: "agents-connect.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve: { cwd: SERVER, script: "test/support/app-serve.ts" },
    prepare: { script: "agents-prepare.mjs" },
  },
  {
    name: "sign-in",
    script: "sign-in.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve: { cwd: SERVER, script: "test/support/oidc-serve.ts" },
    prepare: { script: "sign-in-prepare.mjs" },
  },
  {
    name: "sign-in-saml",
    script: "sign-in-saml.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve: { cwd: SERVER, script: "test/support/saml-serve.ts" },
  },
  {
    name: "sign-in-directory",
    script: "sign-in-directory.steps",
    sizes: "phone",
    viewportOnly: true,
    serve: { cwd: SERVER, script: "test/support/ldap-serve.ts" },
  },
  { name: "sign-in-proxy", script: "sign-in-proxy.mjs" },
  {
    name: "history",
    script: "history.steps",
    sizes: "laptop",
    viewportOnly: true,
    prepare: { script: "history-prepare.mjs" },
  },
  {
    name: "dashboard-page",
    script: "dashboard-page.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "dashboard-page-prepare.mjs" },
  },
  {
    name: "dashboard-page-phone",
    script: "dashboard-page-phone.steps",
    sizes: "phone",
    viewportOnly: true,
    prepare: { script: "dashboard-page-prepare.mjs" },
  },
  // On a phone, where both actions of every row have the least room.
  {
    name: "trash",
    script: "trash.steps",
    sizes: "phone",
    viewportOnly: true,
    prepare: { script: "trash-prepare.mjs" },
  },
  // Last: the data sources they add would be listed on the others' screens.
  {
    name: "combined",
    script: "combined.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "combined-prepare.mjs", dataDir: true },
  },
  {
    name: "large-tables",
    long: true,
    script: "large-tables.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "large-tables-prepare.mjs", dataDir: true },
  },
  {
    name: "large-pivots",
    script: "large-pivots.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "large-tables-prepare.mjs", dataDir: true },
  },
  {
    name: "opening-small",
    script: "opening-small.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "large-tables-prepare.mjs", dataDir: true },
  },
  {
    name: "base-map",
    long: true,
    themes: ["light", "dark"],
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
    needs: ["upload-a-file"],
    script: "upload-small.steps",
    prepare: { script: "colleague-prepare.mjs", args: ["--people-only"] },
    sizes: "phone,zoomed",
    viewportOnly: true,
  },
  { name: "changed-person", script: "changed-person.mjs" },
  { name: "public-links", long: true, script: "public-links.mjs" },
  { name: "distribution-relations", script: "distribution-relations.mjs" },
  { name: "first-opening", script: "first-opening.mjs", themes: ["light"] },
  {
    name: "subscriptions",
    script: "subscriptions.mjs",
    serve: { cwd: SERVER, script: "test/support/smtp-serve.ts" },
  },
  // On a server of its own: the build it serves, with parts Novi does not have.
  {
    name: "own-build",
    script: "own-build.mjs",
    serve: { cwd: SERVER, script: "test/support/own-build-serve.ts" },
  },
  {
    name: "time-and-place-charts",
    long: true,
    script: "time-and-place-charts.mjs",
    prepare: { script: "time-and-place-charts-prepare.mjs", dataDir: true },
  },
  {
    name: "guide-pictures",
    themes: ["light"],
    script: "guide-pictures.steps",
    sizes: "guide",
    viewportOnly: true,
    prepare: { script: "guide-pictures-prepare.mjs" },
  },
  // It adds sign-in providers too, which the sign-in walkthrough expects none of.
  {
    name: "leaving",
    script: "leaving.steps",
    sizes: "desktop",
    viewportOnly: true,
    prepare: { script: "leaving-prepare.mjs", dataDir: true },
  },
  // Last: what it names is in the way on the others' screens.
  { name: "long-text", script: "long-text.mjs" },
];

/**
 * The walkthroughs with those of each source put in. A file in `SOURCES`
 * has a list of entries like these as its default export, each naming the
 * walkthrough it runs right after (`after`), and the folder of what it
 * serves from the repository's root. Files are read in the order of their
 * names, so what runs after one walkthrough keeps one order.
 */
async function withSources(shared) {
  const following = new Map(shared.map((each) => [each.name, []]));
  const names = new Set(following.keys());
  for (const file of readdirSync(SOURCES).sort()) {
    if (!file.endsWith(".mjs")) continue;
    const { default: own } = await import(pathToFileURL(join(SOURCES, file)).href);
    for (const { after, ...each } of own) {
      const place = following.get(after);
      if (place === undefined) {
        throw new Error(`${file}: "${each.name}" runs after "${after}", which is not in the list.`);
      }
      if (names.has(each.name)) {
        throw new Error(`${file}: there is another walkthrough "${each.name}".`);
      }
      names.add(each.name);
      place.push(each);
    }
  }
  return shared.flatMap((each) => [each, ...following.get(each.name)]);
}

const ALL = await withSources(WALKTHROUGHS);

const THEMES = ["light", "dark"];

function parseArgs(argv) {
  const options = {
    build: true,
    shipped: false,
    /** The themes asked for; null for what each walkthrough is worth. */
    themes: null,
    only: null,
    together: false,
    lanes: 4,
    out: join(ROOT, "tmp/walkthroughs"),
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-build") options.build = false;
    else if (arg === "--shipped") options.shipped = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg === "--together") options.together = true;
    else {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Unknown or incomplete option ${arg}.`);
      if (arg === "--themes") options.themes = list(value, THEMES, "theme");
      else if (arg === "--only") {
        options.only = list(
          value,
          ALL.map((each) => each.name),
          "walkthrough",
        );
      } else if (arg === "--out") options.out = resolve(value);
      else if (arg === "--lanes") {
        options.lanes = Number(value);
        if (!Number.isInteger(options.lanes) || options.lanes < 1) {
          throw new Error("--lanes takes how many installations to walk at once: 1 or more.");
        }
      } else throw new Error(`Unknown or incomplete option ${arg}.`);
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
  const twice = names.find((name, at) => names.indexOf(name) !== at);
  if (twice !== undefined) throw new Error(`Name each ${what} once: "${twice}" is there twice.`);
  return names;
}

/**
 * The walkthroughs to run in a theme, in their order: those asked for that
 * are worth walking in it, and what they need. Where no theme was asked for,
 * one that names none is walked in light alone.
 */
function walkedIn(theme, { only, themes }) {
  const worth = ALL.filter(
    (each) =>
      (only === null || only.includes(each.name)) &&
      (each.themes ?? (themes === null ? ["light"] : THEMES)).includes(theme),
  );
  const names = new Set(worth.map((each) => each.name));
  for (const each of ALL) {
    if (names.has(each.name)) for (const needed of each.needs ?? []) names.add(needed);
  }
  return ALL.filter((each) => names.has(each.name));
}

/**
 * The walkthroughs as what one installation walks whole: each that needs no
 * other, followed by those that need it, in their order. The one that sets
 * the installation up is first, then those that take minutes.
 */
function chains(walkthroughs) {
  const chains = [];
  for (const each of walkthroughs) {
    const needed = chains.find((chain) =>
      chain.some((earlier) => each.needs?.includes(earlier.name)),
    );
    if (needed) needed.push(each);
    else chains.push([each]);
  }
  const rank = ([first]) => (first.setsUp ? 0 : first.long ? 1 : 2);
  return chains.sort((a, b) => rank(a) - rank(b));
}

/**
 * Starts a program a walkthrough needs running (`serve`), given the server's
 * address. Resolves once it prints `ready`, with the variables it printed
 * before and a way to stop it; rejects when it ends or takes too long first.
 */
function startServing(serve, base, env, log) {
  const child = spawn(process.execPath, [serve.script, "--base", base], {
    cwd: resolve(ROOT, serve.cwd),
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

/** Walks a theme: its lanes take what waits, chain by chain; returns each walkthrough's outcome. */
async function walkTheme(theme, walkthroughs, options) {
  const out = join(options.out, theme);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const waiting = chains(walkthroughs);
  const lanes = Math.min(options.lanes, waiting.length);
  const lane = async (first, at) => {
    const outcomes = [];
    let chain = first;
    for (let turn = 0; chain !== undefined; turn++) {
      const place = turn === 0 ? `${at}` : `${at}-${turn}`;
      try {
        outcomes.push(...(await installation({ theme, out, at, place, chain, waiting }, options)));
      } catch (error) {
        // An installation that cannot be made ends the run: the others end what they walk.
        waiting.length = 0;
        throw error;
      }
      chain = waiting.shift();
    }
    return outcomes;
  };
  // Each lane starts with a chain of its own: the first has the one that sets up.
  return allOf(waiting.splice(0, lanes).map(lane));
}

/** What each of `walks` returned, in one list, or the first error: once every one has ended and cleaned up. */
async function allOf(walks) {
  const ended = await Promise.allSettled(walks);
  const failed = ended.find((each) => each.status === "rejected");
  if (failed) throw failed.reason;
  return ended.flatMap((each) => each.value);
}

/**
 * Walks `chain` on one new installation, then what still waits; returns
 * each one's outcome. Ends after a chain in which one failed: what it left
 * half done (single sign-on required, say) is no fault of those after it,
 * which go on with a new installation.
 */
async function installation({ theme, out, at, place, chain, waiting }, options) {
  const dataDir = join(out, `data-${place}`);
  const serverLog = join(out, `server-${place}.log`);
  // Installations walked at once take the port asked for, and those after it.
  const asked = Number(process.env.NOVI_WALKTHROUGH_PORT) || 0;
  const before = options.together ? THEMES.indexOf(theme) * options.lanes : 0;
  const port = asked ? asked + before + at : 0;
  const session = {
    NOVI_WALKTHROUGH_THEME: theme,
    NOVI_SCREENSHOT_EMAIL: ADMIN.email,
    NOVI_SCREENSHOT_PASSWORD: ADMIN.password,
  };
  const outcomes = [];
  let server;
  try {
    server = await startServer(dataDir, serverLog, port ? { NOVI_PORT: String(port) } : {});
    if (server.token === null) {
      throw new Error(`The server logged no setup link. Its log is ${serverLog}.`);
    }
    // Where no walkthrough does it through the page.
    if (!chain.some((each) => each.setsUp)) {
      await setUp(server.base, server.token);
      await sampleRead(server.base);
    }
    const failed = new Set();
    const walkthroughs = [...chain];
    for (;;) {
      if (walkthroughs.length === 0) {
        if (failed.size > 0) break;
        walkthroughs.push(...(waiting.shift() ?? []));
      }
      const each = walkthroughs.shift();
      if (each === undefined) break;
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
    await server?.stop();
    if (!options.keep) rmSync(dataDir, { recursive: true, force: true });
  }
  return outcomes;
}

/** The commit the pictures are of, and how many files differ from it. */
function commit() {
  const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }).stdout ?? "";
  const changed = git("status", "--porcelain").split("\n").filter(Boolean).length;
  return `Commit ${git("rev-parse", "HEAD").trim() || "unknown"}, ${changed} files changed.`;
}

/**
 * Whether the source, as `pnpm start` runs it, serves the page and a file the
 * page loads, as the build left it: what a walk on the shipped folder does
 * not see.
 */
async function sourceServes(options) {
  const dataDir = join(options.out, "data-source");
  const log = join(options.out, "server-source.log");
  rmSync(dataDir, { recursive: true, force: true });
  const started = Date.now();
  const outcome = { name: "source", theme: "no theme", ok: false, log };
  let server;
  try {
    server = await startNovi({ dataDir, log, port: await freePort(), program: "src/main.ts" });
    const page = await (await fetch(`${server.base}/`)).text();
    const [path] = /\/assets\/[^"]+\.js/.exec(page) ?? [];
    if (path === undefined) throw new Error("The page loads no file of the build.");
    const file = await (await fetch(`${server.base}${path}`)).text();
    if (file !== readFileSync(join(WEB, "dist", path), "utf8"))
      throw new Error(`${path} is not answered with the build's file.`);
    outcome.ok = true;
  } catch (error) {
    outcome.why = error instanceof Error ? error.message : String(error);
  } finally {
    await server?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const said = outcome.ok ? "ok      " : "FAILED  ";
  console.log(`${said}the source serves the app  ${seconds} s  ${outcome.why ?? ""}`.trimEnd());
  return outcome;
}

async function main() {
  console.log(commit());
  const options = parseArgs(process.argv.slice(2));
  if (options.build) {
    console.log("Building the web app.");
    await buildWebApp(options.out);
    if (options.shipped) await buildShipped(options.out);
  }
  if (options.shipped) process.env.NOVI_WALKTHROUGH_PROGRAM = SHIPPED;
  mkdirSync(options.out, { recursive: true });
  const outcomes = options.shipped ? [await sourceServes(options)] : [];
  // Where no theme was asked for, the few walked in dark too are walked beside the rest.
  if (options.themes === null) options.together = true;
  const walks = (options.themes ?? THEMES)
    .map((theme) => ({ theme, walkthroughs: walkedIn(theme, options) }))
    .filter(({ walkthroughs }) => walkthroughs.length > 0);
  if (walks.length === 0) throw new Error("None of these is walked in that theme.");
  const walk = ({ theme, walkthroughs }) => walkTheme(theme, walkthroughs, options);
  if (options.together) outcomes.push(...(await allOf(walks.map(walk))));
  else for (const each of walks) outcomes.push(...(await walk(each)));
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

stopWhenEnding();
main().catch((error) => {
  stopAll();
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
