#!/usr/bin/env node
// How long a person waits for Novi on a large installation, and what the
// waiting is made of. Builds the web app, serves it on an empty data
// directory as scripts/walkthroughs.mjs does, fills the installation to a
// company's size (scripts/measure/), walks each scene in Chrome, and
// prints one table: a row for each scene, its counts and then its times.
//
//   node scripts/measure.mjs [options]
//
//   --no-build        use apps/web/dist as it is
//   --postgres        keep the application database on the PostgreSQL
//                     server the script starts, as production does
//                     (default: embedded, in the data directory)
//   --only <list>     scenes by name, comma-separated (--list prints them)
//   --times <n>       how many timed passes each scene gets, at least 5
//                     (default: 5), or 0 for the counts alone
//   --out <dir>       where the run makes a folder of its own for the
//                     table, the logs, and each scene's details
//                     (default: tmp/perf)
//   --port <n>        the port the server listens on (default: a free one)
//   --hold            seed, say whom to sign in as, and serve until Ctrl-C,
//                     walking nothing
//   --list            print the scenes and stop
//
// Counts are evidence at any load; a time only as the median of its
// passes, with the spread and the machine's load printed beside it. What
// each column means is in docs/running.md ("Measuring"). It reads and
// writes only what it made: databases on a PostgreSQL server of its own,
// and an installation in its folder, whatever the environment it is
// started in names. The data is under 1 GB and is removed when the run
// ends, as the servers it started are stopped, however it ends.
//
// It needs Chrome, and PostgreSQL's programs as the test suites do
// (scripts/postgres-test-server.mjs).
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { makeDatabase, writeCatalog, writeOrders, writeOrdersFile } from "./measure/data.mjs";
import {
  ADMIN,
  introduction,
  seedDatabase,
  seedThroughApi,
  sizesOf,
} from "./measure/installation.mjs";
import { ending, ownFolder } from "./measure/run.mjs";
import { SCENES } from "./measure/scenes.mjs";
import { table } from "./measure/table.mjs";
import { openWalker } from "./measure/walker.mjs";
import { ownServer } from "./postgres-test-server.mjs";
import { buildWebApp, endAll, freePort, ROOT, setUp, startServer } from "./served-app.mjs";

function parseArgs(argv) {
  const options = {
    build: true,
    postgres: false,
    only: null,
    times: 5,
    out: join(ROOT, "tmp/perf"),
    port: null,
    hold: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-build") options.build = false;
    else if (arg === "--postgres") options.postgres = true;
    else if (arg === "--hold") options.hold = true;
    else if (arg === "--list") {
      for (const scene of SCENES) console.log(`${scene.name.padEnd(24)} ${scene.says}`);
      process.exit(0);
    } else {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Unknown or incomplete option ${arg}.`);
      if (arg === "--only") options.only = value.split(",").map((name) => name.trim());
      else if (arg === "--times") options.times = Number(value);
      else if (arg === "--out") options.out = resolve(value);
      else if (arg === "--port") options.port = Number(value);
      else throw new Error(`Unknown or incomplete option ${arg}.`);
    }
  }
  for (const name of options.only ?? []) {
    if (!SCENES.some((scene) => scene.name === name)) {
      throw new Error(`There is no scene named "${name}"; --list prints them.`);
    }
  }
  if (!Number.isInteger(options.times) || (options.times !== 0 && options.times < 5)) {
    throw new Error("--times takes a whole number of at least 5, or 0 for the counts alone.");
  }
  return options;
}

const load = () =>
  loadavg()
    .map((value) => value.toFixed(1))
    .join(" ");

/** Says what is being done and, once done, how long it took. */
async function step(what, work) {
  const started = performance.now();
  process.stdout.write(`${what} ... `);
  const result = await work();
  console.log(`${((performance.now() - started) / 1000).toFixed(1)} s`);
  return result;
}

/**
 * The counting server (`apps/server/scripts/measured-server.ts`) with what
 * a scene needs of it: `start` and `stop`, `reset` its counts, and `read`
 * them.
 */
function measuredServer({ dataDir, log, port, env }) {
  let server = null;
  const ask = (type) =>
    new Promise((done, fail) => {
      const { child } = server;
      const answered = (message) => {
        if (message.type !== type) return;
        child.off("message", answered);
        child.off("exit", ended);
        done(message);
      };
      const ended = () => fail(new Error(`The server stopped. Its log is ${log}.`));
      child.on("message", answered);
      child.once("exit", ended);
      child.send({ type });
    });
  return {
    get base() {
      return `http://localhost:${port}`;
    },
    async start() {
      server = await startServer({
        dataDir,
        log,
        port,
        env,
        program: "scripts/measured-server.ts",
        nodeArgs: ["--expose-gc"],
        ipc: true,
      });
      return server;
    },
    async stop() {
      await server?.stop();
      server = null;
    },
    reset: () => ask("reset"),
    read: async () => (await ask("read")).tally,
  };
}

/** One run, `onEnd` taking what undoes each thing it makes. */
async function measure(options, onEnd) {
  const out = ownFolder(options.out);
  console.log(`This run's folder is ${out}.`);
  if (options.build) await step("Building the web app", () => buildWebApp(out));

  const dataDir = join(out, "data");
  onEnd(async () => {
    await endAll();
    // A server that was stopped may still be letting go of its files.
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const { url, stop } = await step("Starting PostgreSQL", ownServer);
  onEnd(stop);
  const env = { NOVI_ALLOWED_HOSTS: new URL(url).hostname };
  if (options.postgres) {
    env.NOVI_DATABASE_URL = await makeDatabase(url, "novi");
    env.NOVI_SECRET_KEY = randomBytes(32).toString("base64");
  }
  const ordersFile = join(dataDir, "files", "orders.duckdb");
  const [catalogUrl, shopUrl] = await step("Writing the data sources", async () => {
    await writeOrdersFile(ordersFile);
    const catalog = await makeDatabase(url, "ledger");
    await writeCatalog(catalog);
    const shop = await makeDatabase(url, "shop");
    await writeOrders(shop);
    return [catalog, shop];
  });

  const port = options.port ?? (await freePort());
  const server = measuredServer({ dataDir, log: join(out, "server.log"), port, env });
  onEnd(() => server.stop());
  const installation = await step("Setting up through the API", async () => {
    const { base, token } = await server.start();
    await setUp(base, token, ADMIN);
    return seedThroughApi({ base, catalogUrl, shopUrl, ordersFile });
  });
  await step("Adding the people and the questions", async () => {
    await server.stop();
    await seedDatabase(installation, {
      out,
      env: { ...env, NOVI_DATA_DIR: dataDir, NOVI_PORT: String(port) },
    });
    await server.start();
  });

  if (options.hold) {
    console.log(`\n${introduction(installation, server.base)}`);
    await new Promise(() => {});
  }

  const walker = await openWalker({ server, installation, out });
  onEnd(() => walker.close());
  const chosen = SCENES.filter((scene) => options.only?.includes(scene.name) ?? true);
  const before = load();
  const figures = [];
  /** What was taken so far, written after each scene: a run that is stopped leaves it. */
  const write = () => {
    const text = [
      `Application database: ${options.postgres ? "PostgreSQL" : "embedded (PGlite)"}.`,
      `Installation: ${sizesOf(installation)}.`,
      `Load averages: ${before} at the first scene, ${load()} after the last.`,
      `Scenes: ${figures.length} of ${chosen.length}. Timed passes of each: ${options.times}.`,
      "",
      table(figures),
    ].join("\n");
    writeFileSync(join(out, "table.txt"), `${text}\n`);
    return text;
  };
  for (const scene of chosen) {
    try {
      const figure = await step(scene.name, () => walker.walk(scene, options.times));
      figures.push(figure);
      writeFileSync(join(out, `${scene.name}.json`), JSON.stringify(figure, null, 2));
      write();
    } catch (error) {
      // The rest are still worth measuring.
      console.log(`FAILED\n${error instanceof Error ? error.message : error}`);
      process.exitCode = 1;
    }
  }
  console.log(
    `\n${write()}\n\nThis table, and each scene's requests and statements, are in ${out}.`,
  );
}

const { onEnd, end } = ending();
try {
  await measure(parseArgs(process.argv.slice(2)), onEnd);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await end();
}
