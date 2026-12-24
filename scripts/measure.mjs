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
//   --times <n>       how many timed passes each scene gets (default: 5;
//                     0 for the counts alone)
//   --out <dir>       the table, the logs, and each scene's details
//                     (default: tmp/perf/last)
//   --port <n>        the port the server listens on (default: a free one)
//   --hold            seed, print how to sign in, and serve until Ctrl-C,
//                     walking nothing
//   --list            print the scenes and stop
//
// Counts are evidence at any load; a time only as the median of its
// passes, with the spread and the machine's load printed beside it. What
// each column means is in docs/running.md ("Measuring"). The data written
// is under 1 GB, in `--out`, and is removed when the script ends, as the
// servers it started are stopped, however it ends.
//
// It needs Chrome, and PostgreSQL's programs as the test suites do
// (scripts/postgres-test-server.mjs).
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { makeDatabase, writeCatalog, writeOrders, writeOrdersFile } from "./measure/data.mjs";
import { ADMIN, seedDatabase, seedThroughApi } from "./measure/installation.mjs";
import { SCENES } from "./measure/scenes.mjs";
import { table } from "./measure/table.mjs";
import { openWalker } from "./measure/walker.mjs";
import { setup as startPostgres, teardown as stopPostgres } from "./postgres-test-server.mjs";
import {
  buildWebApp,
  freePort,
  ROOT,
  setUp,
  startServer,
  stopAll,
  stopWhenEnding,
} from "./served-app.mjs";

function parseArgs(argv) {
  const options = {
    build: true,
    postgres: false,
    only: null,
    times: 5,
    out: join(ROOT, "tmp/perf/last"),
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
  if (!Number.isInteger(options.times) || options.times < 0) {
    throw new Error("--times takes a whole number.");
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { out } = options;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  if (options.build) await step("Building the web app", () => buildWebApp(out));

  let provided = null;
  await startPostgres({ provide: (_, value) => (provided = value) });
  if (provided.url === null) throw new Error(provided.reason);
  const dataDir = join(out, "data");
  let server = null;
  let walker = null;
  try {
    const url = provided.url;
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
    server = measuredServer({ dataDir, log: join(out, "server.log"), port, env });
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
      console.log(`\n${server.base}, until Ctrl-C.`);
      for (const { email, password } of Object.values(installation.people)) {
        console.log(`  ${email}  ${password}`);
      }
      console.log(JSON.stringify({ ...installation, copies: undefined }, null, 2));
      await new Promise(() => {});
    }

    walker = await openWalker({ server, installation, out });
    const chosen = SCENES.filter((scene) => options.only?.includes(scene.name) ?? true);
    const before = load();
    const figures = [];
    /** What was taken so far, written after each scene: a run that is stopped leaves it. */
    const write = () => {
      const text = [
        `Application database: ${options.postgres ? "PostgreSQL" : "embedded (PGlite)"}.`,
        `Load averages: ${before} at the first scene, ${load()} after the last.`,
        `Scenes: ${figures.length} of ${chosen.length}.`,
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
    console.log(`\n${write()}\n\nEach scene's requests and statements are in ${out}.`);
  } finally {
    await walker?.close();
    await server?.stop();
    await stopPostgres();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

stopWhenEnding();
main().catch((error) => {
  stopAll();
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
