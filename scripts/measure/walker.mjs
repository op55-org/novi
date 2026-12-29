// Walks the scenes: each once for its counts, with every request, render,
// and byte of script that ran noted, then in as many plain passes as
// asked for its times. A pass is a browser context of its own, with an
// empty cache and the session of the person whose scene it is; the server
// is one for all of them, with what it holds from the passes before.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { WEB } from "../served-app.mjs";
import { client } from "./installation.mjs";

const { chromium } = createRequire(join(WEB, "package.json"))("playwright-core");
const PAGE = readFileSync(new URL("./page.js", import.meta.url), "utf8");

const WINDOW = { width: 1280, height: 800 };
/** How long a scene may wait for a part of it, in milliseconds. */
const WAIT_MS = 120_000;
/** A page asking nothing for this long has settled, in milliseconds. */
const QUIET_MS = 500;
const KB = 1024;
const MB = 1024 * 1024;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sum = (values) => values.reduce((total, value) => total + value, 0);

export function spread(values) {
  const sorted = values.filter((value) => value !== undefined).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { median, least: sorted[0], most: sorted.at(-1), passes: sorted.length };
}

/** `marks` (functions by name) as the page's text. */
const written = (marks) =>
  `{ ${Object.entries(marks)
    .map(([name, seen]) => `${name}: ${seen}`)
    .join(", ")} }`;

/** Every request a page makes, as the browser's network counts it. */
async function watchRequests(page) {
  const session = await page.context().newCDPSession(page);
  await session.send("Network.enable");
  const requests = new Map();
  let open = 0;
  let quietSince = Date.now();
  session.on("Network.requestWillBeSent", ({ requestId, request, timestamp }) => {
    if (!request.url.startsWith("http")) return;
    open++;
    requests.set(requestId, {
      what: `${request.method} ${new URL(request.url).pathname}`,
      started: timestamp,
      wire: 0,
      decoded: 0,
    });
  });
  session.on("Network.responseReceived", ({ requestId, response }) => {
    const request = requests.get(requestId);
    if (!request) return;
    request.status = response.status;
    request.type = response.mimeType;
    request.encoding = response.headers["content-encoding"] ?? response.headers["Content-Encoding"];
    request.cached = response.fromDiskCache || response.fromPrefetchCache === true;
  });
  session.on("Network.requestServedFromCache", ({ requestId }) => {
    const request = requests.get(requestId);
    if (request) request.cached = true;
  });
  session.on("Network.dataReceived", ({ requestId, dataLength }) => {
    const request = requests.get(requestId);
    if (request) request.decoded += dataLength;
  });
  const ended = ({ requestId, timestamp, encodedDataLength }) => {
    const request = requests.get(requestId);
    if (!request || request.ms !== undefined) return;
    request.wire = encodedDataLength ?? 0;
    request.ms = Math.round((timestamp - request.started) * 1000);
    open--;
    quietSince = Date.now();
  };
  session.on("Network.loadingFinished", ended);
  session.on("Network.loadingFailed", ended);
  return {
    clear() {
      requests.clear();
      open = 0;
    },
    async settled() {
      const until = Date.now() + WAIT_MS;
      while (open > 0 || Date.now() - quietSince < QUIET_MS) {
        if (Date.now() > until) throw new Error("The page never stopped asking.");
        await sleep(50);
      }
    },
    /** The requests the network carried, in order, each started so many ms after the first. */
    list() {
      const all = [...requests.values()];
      const first = Math.min(...all.map((request) => request.started));
      return all
        .filter((request) => !request.cached)
        .map((request) => ({ ...request, started: Math.round((request.started - first) * 1000) }));
    },
  };
}

/**
 * Waits until `condition`, as the page's text, holds. Playwright's own
 * `waitForFunction` evaluates text inside the page, which the content
 * security policy refuses.
 */
export async function until(page, condition, waitMs = WAIT_MS) {
  const late = Date.now() + waitMs;
  while (!(await page.evaluate(condition))) {
    if (Date.now() > late) throw new Error(`It never came: ${condition}`);
    await sleep(25);
  }
}

/**
 * The bytes of a script's text, as UTF-8, inside functions that ran.
 * Chrome gives places in the text in UTF-16 units, which are bytes only
 * where the text is ASCII.
 */
export function usedBytes({ source = "", functions }) {
  const edges = functions
    .flatMap(({ ranges }) => ranges)
    .sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  // Ranges nest, and the innermost says whether its text ran.
  const inside = [];
  let used = 0;
  let at = 0;
  const upTo = (offset) => {
    if (inside.at(-1)?.count > 0) used += Buffer.byteLength(source.slice(at, offset));
    at = offset;
  };
  for (const range of edges) {
    while (inside.length > 0 && inside.at(-1).endOffset <= range.startOffset) {
      upTo(inside.at(-1).endOffset);
      inside.pop();
    }
    upTo(range.startOffset);
    inside.push(range);
  }
  while (inside.length > 0) {
    upTo(inside.at(-1).endOffset);
    inside.pop();
  }
  return used;
}

const bytesOf = ({ source = "" }) => Buffer.byteLength(source);

/** Rows of the answers in the stream of JSON lines a run or a window is answered with. */
function rowsSent(text) {
  let rows = 0;
  for (const line of text.split("\n")) {
    // Not the `result-values` lines a large answer's values come in before it.
    if (!/"type":"result"[,}]/.test(line.slice(0, 200))) continue;
    rows += JSON.parse(line).result?.rowCount ?? 0;
  }
  return rows;
}

const SCRIPT = /javascript/;

/** What the server did, without what no request asked for (jobs, heartbeats) unless `jobs`. */
export function serverCounts(tally, { jobs = false, but = [] } = {}) {
  const work = Object.entries(tally.byRoute)
    .filter(([route]) => (jobs || route !== "background") && !but.includes(route))
    .map(([, each]) => each);
  return {
    statements: sum(work.map((each) => each.statements)),
    sourceRuns: sum(work.map((each) => each.sourceRuns)),
    sourceRows: sum(work.map((each) => each.sourceRows)),
    heapPeakMb: tally.heap.peak / MB,
    heapGrowthMb: (tally.heap.peak - tally.heap.before) / MB,
    serverCpuMs: tally.cpuMs,
  };
}

export async function openWalker({ server, installation, out }) {
  const browser = await chromium.launch({
    channel: "chrome",
    // On a signal Playwright would close it and end the process; the run ends by itself (`run.mjs`).
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  const people = {};
  for (const [who, person] of Object.entries(installation.people)) {
    people[who] = client(server.base);
    await people[who].signIn(person);
  }
  const context = { server, installation, people, base: server.base, out };

  /** One pass of a scene in the browser; with `counting`, all it can count besides. */
  async function pass(scene, counting) {
    const browsing = await browser.newContext({ viewport: WINDOW, baseURL: server.base });
    try {
      await browsing.addCookies(people[scene.as].cookies());
      const page = await browsing.newPage();
      page.setDefaultTimeout(WAIT_MS);
      const faults = [];
      page.on("pageerror", (error) => faults.push(error.message));
      const opens = scene.open !== undefined;
      const marks = written(scene.marks);
      const starts = opens ? `window.__measure.begin(${marks}, "navigation");` : "";
      await page.addInitScript(
        `${PAGE}\n${counting ? "window.__measure.count();" : ""}\n${starts}`,
      );
      const requests = await watchRequests(page);
      const given = { ...context, page, settled: requests.settled };

      if (!opens) {
        await scene.before(given);
        await requests.settled();
        requests.clear();
        await page.evaluate(`window.__measure.begin(${marks}, "${scene.from ?? "input"}")`);
      }
      const texts = [];
      if (counting) {
        page.on("response", (response) => {
          if (/\/(run|window)$/.test(new URL(response.url()).pathname)) {
            texts.push(response.text().catch(() => ""));
          }
        });
        await page.coverage.startJSCoverage({ resetOnNavigation: false });
        await server.reset();
      }
      if (opens) await page.goto(scene.open(installation), { waitUntil: "commit" });
      else await scene.act(given);
      await until(page, "window.__measure.done()").catch(async (error) => {
        await page.screenshot({ path: join(out, `${scene.name}-failed.png`) });
        const missing = await page.evaluate("window.__measure.missing()");
        throw new Error(
          `${scene.name}: ${missing.join(" and ")} never came. ${[error.message, ...faults].join(" ")} The page is in ${scene.name}-failed.png.`,
        );
      });
      await requests.settled();
      const read = await page.evaluate("window.__measure.read()");
      if (opens) {
        read.found.content = await page.evaluate(
          `performance.getEntriesByName("first-contentful-paint")[0]?.startTime`,
        );
      }
      if (!counting) return read;

      const tally = await server.read();
      const scripts = await page.coverage.stopJSCoverage();
      const list = requests.list();
      const fetched = list.filter((request) => SCRIPT.test(request.type ?? ""));
      const part = scene.part
        ? await page.evaluate(`window.__measure.renders(${JSON.stringify(scene.part)})`)
        : null;
      await page.screenshot({ path: join(out, `${scene.name}.png`) });
      return {
        counts: {
          requests: list.length,
          apiRequests: list.filter((request) => request.what.includes(" /api/")).length,
          wireKb: sum(list.map((request) => request.wire)) / KB,
          decodedKb: sum(list.map((request) => request.decoded)) / KB,
          scriptKb: sum(fetched.map((request) => request.decoded)) / KB,
          evaluatedKb: sum(scripts.map(bytesOf)) / KB,
          usedKb: sum(scripts.map(usedBytes)) / KB,
          rowsSent: sum((await Promise.all(texts)).map(rowsSent)),
          commits: read.commits,
          renders: read.renders,
          part,
          ...serverCounts(tally),
        },
        requests: list,
        scripts: scripts
          .map((script) => ({
            url: script.url.replace(server.base, ""),
            kb: Math.round(bytesOf(script) / KB),
            usedKb: Math.round(usedBytes(script) / KB),
          }))
          .sort((a, b) => b.kb - a.kb),
        byRoute: tally.byRoute,
      };
    } finally {
      await browsing.close();
      await scene.after?.(context);
    }
  }

  return {
    async walk(scene, times) {
      const { counts, ...details } = scene.measure
        ? await scene.measure(context)
        : await pass(scene, true);
      const reads = [];
      for (let n = 0; n < times; n++) {
        reads.push(scene.measure ? (await scene.measure(context)).read : await pass(scene, false));
      }
      const names = ["content", "usable", "answer"];
      return {
        name: scene.name,
        says: scene.says,
        counts,
        times: Object.fromEntries(
          names.map((name) => [name, spread(reads.map((read) => read.found[name]))]),
        ),
        longTasks: spread(reads.map((read) => read.longTasks)),
        longTaskMs: spread(reads.map((read) => read.longTaskMs)),
        ...details,
      };
    },
    close: () => browser.close(),
  };
}
