import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { IdleHosts, idleHosts } from "@novi/connectors";
import type { ResultSet, Visualization } from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawPicture,
  drawsAsPicture,
  drawVisualization,
} from "@novi/viz";
import { makeResult, revenueByMonth } from "@novi/viz/fixtures";
import { Resvg } from "@resvg/resvg-js";
import { afterAll, expect, it, vi } from "vitest";
import { emailMessage } from "../src/channels/email-message.ts";
import { rasterize } from "../src/subscriptions/draw.ts";
import {
  type Answer,
  DRAWING_LIMITS,
  type DrawingLimits,
  PICTURE_ROOM,
  Pictures,
} from "../src/subscriptions/pictures.ts";
import { PATIENT_DRAWING } from "./support/server.ts";
import { opening, settled, waitFor } from "./support/waiting.ts";

const pictures = new Pictures(new AbortController().signal, { limits: PATIENT_DRAWING });
afterAll(() => pictures.close());
const answerPart = async (title: string, result: ResultSet, choice: Visualization) => {
  const answer = await pictures.answer({ title, result, choice, locale: "en" });
  const mail = emailMessage(
    {
      report: { name: title, title, owner: "Owner", open: "http://localhost", parts: [answer] },
      id: "id",
      origin: "http://localhost",
      token: "secret",
    },
    "novi@example.org",
  );
  return { ...mail, file: mail.files[0], answer };
};
it("the rasterizer refuses a file reference itself", () => {
  expect(() =>
    rasterize('<svg width="40" height="40"><image href="/tmp/report.png"/></svg>'),
  ).toThrow(/cannot hold/);
});

const registry = createVisualizationRegistry(builtinVisualizations());

/** One number by category and by a year of just two, as the builder gives this year and last. */
const revenueOfTwoYears = (): ResultSet =>
  makeResult(
    [
      { name: "category", displayName: "Category", baseType: "string" },
      { name: "year", displayName: "Year", baseType: "string" },
      { name: "revenue", displayName: "Revenue", baseType: "decimal", kind: "aggregation" },
    ],
    [
      ["Books", "2025", 38_400],
      ["Books", "2026", 35_100],
      ["Toys", "2025", 22_700],
      ["Toys", "2026", 31_900],
    ],
  );

it.each(registry.list())(
  "writes the app's static picture or displayed rows for $id",
  async (definition) => {
    const example = await definition.example?.();
    if (!example) throw new Error(`Missing example for ${definition.id}`);
    const { title, result, settings = {} } = example;
    const choice = { type: definition.id, settings };
    const context = {
      title,
      theme: "light" as const,
      locale: "en",
      separateNotes: true,
      width: 304,
      height: 360,
      timeZone: result.timeZone,
      mode: "static" as const,
    };
    const { drawing } = await drawVisualization(registry, result, choice, context);
    const part = await answerPart(title, result, choice);
    if (!drawsAsPicture(drawing)) {
      expect(part.html).toContain("<table");
      return;
    }
    const picture = drawPicture(
      await registry.load(definition.id),
      definition.id,
      result,
      settings,
      context,
    );
    // A visible relationship arrow in the axis title is outside both Latin faces.
    if (/<text[^>]*>[^<]*→/.test(picture.svg)) {
      expect(part.files).toEqual([]);
      expect(part.html).toContain("<table");
      expect(part.text).toContain("Product → Category");
      return;
    }
    const textSizes = Array.from(picture.svg.matchAll(/font-size="([\d.]+)"/g), (match) =>
      Number(match[1]),
    );
    expect(textSizes.length).toBeGreaterThan(0);
    expect((Math.min(...textSizes) * 320) / context.width).toBeGreaterThanOrEqual(11);
    const font = "Atkinson Hyperlegible Next";
    const fontFiles = ["latin", "latin-ext"].map((part) =>
      fileURLToPath(
        new URL(`../fonts/atkinson-hyperlegible-next-${part}-wght-normal.ttf`, import.meta.url),
      ),
    );
    const expected = new Resvg(picture.svg, {
      fitTo: { mode: "zoom", value: 4 },
      font: { loadSystemFonts: false, fontFiles, defaultFontFamily: font, sansSerifFamily: font },
    })
      .render()
      .asPng();
    expect(part.file?.content.equals(expected)).toBe(true);
    expect(part.text).toContain(picture.description);
    if (drawing.kind === "tile") expect(picture.description.length).toBeGreaterThan(0);
  },
);

it.each([
  { id: "calendar", what: "weeks across" },
  { id: "calendar", what: "a row a month", settings: { layout: "months" } },
  { id: "timeline", what: "lanes" },
  { id: "change", what: "two numbers" },
  { id: "change", what: "two years of one number", result: revenueOfTwoYears },
  { id: "countries", what: "a continent" },
])("draws a $id of $what in an email, and says what it is of", async (one) => {
  const example = await registry.get(one.id)?.example?.();
  if (!example) throw new Error();
  const result = one.result?.() ?? example.result;
  const choice = { type: one.id, settings: one.settings ?? {} };
  const part = await answerPart("Shop", result, choice);
  expect(part.answer.kind).toBe("picture");
  expect(part.file?.content.readUInt32BE(16)).toBeGreaterThanOrEqual(1120);
  expect(part.html).not.toContain("<table");
  expect(part.text).toContain(`${result.rowCount} rows. Open in Novi to see the chart.`);
  expect(part.text).toContain("Data as of");
});

it("reuses an identical authorized picture within one sending only and draws for a phone", async () => {
  const example = await registry
    .list()
    .find((d) => d.id === "bar")
    ?.example?.();
  if (!example) throw new Error();
  const { result, title } = example;
  const choice = { type: "bar", settings: {} };

  const first = await answerPart(title, result, choice);
  const again = await answerPart(title, { ...result, runId: "another", fromCache: true }, choice);
  expect(first.answer === again.answer).toBe(true);
  expect(first.file?.content.readUInt32BE(16)).toBeGreaterThanOrEqual(1120);
  const changed = await answerPart("Changed", result, choice);
  expect(changed.answer === first.answer).toBe(false);
});

it("prints notices outside the picture and aligns numeric cells", async () => {
  const example = await registry
    .list()
    .find((d) => d.id === "bar")
    ?.example?.();
  if (!example) throw new Error();
  const part = await answerPart("Example", example.result, { type: "bar", settings: { title: 7 } });
  expect(part.html).toContain("<p>Title could not");
  expect(
    (await answerPart("Table", example.result, { type: "table", settings: {} })).html,
  ).toContain("text-align:right");
});

/** The bar chart's example with every category replaced by `label` and its row's number. */
const barLabelled = async (label: string): Promise<ResultSet> => {
  const example = await registry
    .list()
    .find((d) => d.id === "bar")
    ?.example?.();
  if (!example) throw new Error();
  return {
    ...example.result,
    data: [
      Array.from({ length: example.result.rowCount }, (_, i) => `${label} ${i}`),
      ...example.result.data.slice(1),
    ],
  };
};

it("says a chart's goal in a report's words by its measure and in its measure's format", async () => {
  const settings = { y: ["sum_total", "count"], goalLabel: "Target" };
  const drawn = await answerPart("Sales", revenueByMonth(), {
    type: "line",
    settings: { ...settings, goal: 500, goalFor: "count" },
  });
  expect(drawn.file).toBeDefined();
  expect(drawn.text).toContain("Target for Count: 500.");
  const outside = await answerPart("Sales", revenueByMonth(), {
    type: "line",
    settings: { ...settings, goal: 2_000_000, yMax: 1_000_000 },
  });
  expect(outside.text).toContain(
    "Target for Sum of Total (2,000,000.00) is outside what the chart shows.",
  );
  // Of a line that is not drawn, nothing else is said.
  expect(outside.text.split("Target")).toHaveLength(2);
});

it("keeps XML controls and apparent markup in a category out of the drawing", async () => {
  const markup = '</text><image href="/tmp/report.png"/> online = 1';
  const title = `control \u0000\u0008 ${markup}`;
  // No NUL in the categories: a NUL is shown as a symbol the drawing's fonts lack.
  const changed = await barLabelled(`control \u0008 ${markup}`);
  const part = await answerPart(title, changed, { type: "bar", settings: {} });
  expect(part.file?.content.length).toBeGreaterThan(1000);
  expect(part.html).not.toContain("<image");
  const other = new Pictures(new AbortController().signal, { limits: PATIENT_DRAWING });
  try {
    expect(
      (await other.answer({
        title,
        result: changed,
        choice: { type: "bar", settings: {} },
        locale: "en",
      })) === part.answer,
    ).toBe(false);
  } finally {
    await other.close();
  }
});

it("sends a chart whose categories hold a NUL as rows that show it", async () => {
  const changed = await barLabelled('nul \u0000 </text><image href="/tmp/report.png"/> online');
  const part = await answerPart("Categories with a NUL", changed, { type: "bar", settings: {} });
  expect(part.file).toBeUndefined();
  expect(part.html).toContain("<table");
  expect(part.html).toContain("nul \u2400 ");
  expect(part.html).not.toContain("<image");
  expect(part.html).not.toContain("\u0000");
});

it("sends it as rows too where the chart would shorten the name before the NUL", async () => {
  const long = `Household and garden equipment, imported by the wholesale team \u0000 online`;
  const changed = await barLabelled(long);
  const part = await answerPart("Long categories", changed, { type: "bar", settings: {} });
  expect(part.file).toBeUndefined();
  expect(part.html).toContain("wholesale team \u2400 online");
});

it("keeps controls out of message fields, alternative text and cells", () => {
  const bad = Array.from({ length: 160 }, (_, i) => i).filter(
    (n) => (n < 32 && n !== 9 && n !== 10 && n !== 13) || n >= 127,
  );
  const name = `left${String.fromCodePoint(...bad)}right\r\nA\u2028B\u2029C`;
  const message = emailMessage(
    {
      report: {
        name,
        title: name,
        owner: name,
        open: "https://novi.example",
        parts: [
          { kind: "text", text: "first\tvalue\r\nsecond" },
          { kind: "heading", text: name },
          {
            kind: "picture",
            title: name,
            description: name,
            summary: name,
            content: Buffer.from("png"),
          },
          {
            kind: "table",
            title: name,
            description: name,
            lines: [[name], [name]],
            align: ["start"],
            notes: [name],
          },
        ],
      },
      id: "id",
      origin: "https://novi.example",
      token: "secret",
    },
    "report@example.org",
  );
  for (const text of [message.subject, message.text, message.html]) {
    for (const n of [...bad, 13, 0x2028, 0x2029])
      expect(text).not.toContain(String.fromCodePoint(n));
  }
  expect(message.subject).toBe("leftright A B C");
  expect(message.text).toContain("first\tvalue\nsecond");
  expect(message.html).toContain('alt="leftright A B C"');
  expect(message.html).toMatch(/<td [^>]*>leftright/);
});

it.each([
  ["Plan\u202e", "https://evil.example\\@good.example/", "https://evil.example/@good.example/"],
  [
    "خطة المبيعات",
    "https://evil.example/\r\nBcc: x@evil.example",
    "https://evil.example/Bcc:%20x@evil.example",
  ],
])("isolates a link destination from the label %s in both alternatives", (label, url, href) => {
  const message = emailMessage(
    {
      report: {
        name: "Report",
        title: "Report",
        owner: "Owner",
        open: "https://novi.example",
        parts: [{ kind: "link", label, url }],
      },
      id: "id",
      origin: "https://novi.example",
      token: "secret",
    },
    "report@example.org",
  );
  expect(message.html).toContain(`href="${href}">${label}</a> (evil.example)`);
  expect(message.html).toMatch(/<a style="[^"]*unicode-bidi:isolate/);
  expect(message.text).toContain(`${label}\n${href}`);
  expect(message.text).not.toContain(url);
});

/**
 * A thread whose charts are those of a module beside the tests, and what it may be asked to draw.
 * `counts` settles once a limit is being counted: `startMs` as a part is asked for, `drawingMs` as
 * the thread begins it.
 */
async function threadOf(
  module: string,
  { startMs, drawingMs }: DrawingLimits = DRAWING_LIMITS,
  signal = new AbortController().signal,
  hosts = idleHosts,
) {
  const visualizations = new URL(module, new URL("./support/", import.meta.url));
  const input = { title: "Sales", locale: "en", result: await exampleOf("bar") };
  const counts = { startMs: opening(), drawingMs: opening() };
  const limits: DrawingLimits = {
    get startMs() {
      counts.startMs.open();
      return startMs;
    },
    get drawingMs() {
      counts.drawingMs.open();
      return drawingMs;
    },
  };
  return {
    pictures: new Pictures(signal, { visualizations, limits, hosts }),
    counts: { startMs: counts.startMs.promise, drawingMs: counts.drawingMs.promise },
    part: (type: string) => ({ ...input, choice: { type, settings: {} } }),
  };
}

it.each([
  { what: "the charts", each: "", type: "bar" },
  { what: "the chart asked for", each: "&each", type: "bar" },
  { what: "the chart chosen for the result", each: "&each", type: "auto" },
])("draws the first chart however long the thread takes to load $what", async ({ each, type }) => {
  const folder = await mkdtemp(join(tmpdir(), "novi-charts-"));
  const [held, until] = [join(folder, "held"), join(folder, "until")];
  const asked = new URLSearchParams({ held, until });
  const { pictures, part } = await threadOf(`./held-visualizations.ts?${asked}${each}`);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const drawn = pictures.answer(part(type));
    await waitFor(() => existsSync(held), "the load");
    // What the thread said before it loads is read by now.
    await pause(20);
    // Longer than a drawing may take, and within what a start may.
    vi.advanceTimersByTime(DRAWING_LIMITS.startMs - 1);
    await writeFile(until, "");
    expect((await drawn).kind).toBe("picture");
  } finally {
    vi.useRealTimers();
    await pictures.close();
    await rm(folder, { recursive: true, force: true });
  }
});

/** Sees `drawing` given up once `ms` are over from when its limit began to count, and not before. */
async function givenUp(drawing: Promise<Answer>, counts: Promise<void>, ms: number) {
  const ended = expect(drawing).rejects.toThrow(/drawing/i);
  await counts;
  vi.advanceTimersByTime(ms - 1);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1);
  expect(vi.getTimerCount()).toBe(0);
  await ended;
}
/** Longer than a test lasts, as a timer counts. */
const NEVER = 2 ** 31 - 1;

it("ends a drawing that never ends, and starts another thread for the next part", async () => {
  const { drawingMs } = DRAWING_LIMITS;
  const limits = { startMs: NEVER, drawingMs };
  const { pictures, counts, part } = await threadOf("./endless-visualizations.ts", limits);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await givenUp(pictures.answer(part("endless")), counts.drawingMs, drawingMs);
    expect((await pictures.answer(part("bar"))).kind).toBe("picture");
  } finally {
    vi.useRealTimers();
    await pictures.close();
  }
});

it("goes on with another thread where one fails after it has drawn", async () => {
  const { pictures, part } = await threadOf("./endless-visualizations.ts", PATIENT_DRAWING);
  try {
    expect((await pictures.answer(part("leaving"))).kind).toBe("table");
    // Unheard, what fails in the thread now would end this process.
    await waitFor(() => !pictures.running, "the thread's end");
    expect((await pictures.answer(part("bar"))).kind).toBe("picture");
  } finally {
    await pictures.close();
  }
});

/** A machine with `left` bytes of memory, and its idle engine processes. */
function machineWith(left: number) {
  const machine = { left, told: 0 };
  const hosts = new IdleHosts(() => machine.left);
  /** One more idle process, which is gone only once what this returns is called. */
  const idle = () => {
    const { promise, open } = opening();
    const close = () => {
      machine.told++;
      return promise;
    };
    hosts.rest(close, 60_000);
    return open;
  };
  return { machine, hosts, idle };
}

it("draws once an idle engine process is gone where a thread, or a further picture, has too little memory", async () => {
  const { machine, hosts, idle } = machineWith(PICTURE_ROOM.first - 1);
  const limits = PATIENT_DRAWING;
  const drawing = new Pictures(new AbortController().signal, { limits, hosts });
  const result = await exampleOf("bar");
  const ask = (title: string) =>
    drawing.answer({ title, result, choice: { type: "bar", settings: {} }, locale: "en" });
  try {
    const firstGone = idle();
    const first = ask("First");
    expect(await settled(first)).toBe(false);
    expect(machine.told).toBe(1);
    expect(drawing.running).toBe(false);
    firstGone();
    expect((await first).kind).toBe("picture");

    const nextGone = idle();
    machine.left = PICTURE_ROOM.next;
    expect((await ask("Second")).kind).toBe("picture");
    machine.left--;
    // One drawn before needs nothing.
    await ask("Second");
    expect(machine.told).toBe(1);
    const third = ask("Third");
    expect(await settled(third)).toBe(false);
    expect(machine.told).toBe(2);
    nextGone();
    expect((await third).kind).toBe("picture");
  } finally {
    await drawing.close();
  }
});

it("makes a thread's room where the one it had ends while an idle process does", async () => {
  const { machine, hosts, idle } = machineWith(PICTURE_ROOM.first);
  const visualizations = new URL("./support/endless-visualizations.ts", import.meta.url);
  const { signal } = new AbortController();
  const drawing = new Pictures(signal, { visualizations, limits: PATIENT_DRAWING, hosts });
  const result = await exampleOf("bar");
  const ask = (type: string) =>
    drawing.answer({ title: "Sales", result, choice: { type, settings: {} }, locale: "en" });
  try {
    expect((await ask("leaving")).kind).toBe("table");
    const gone = idle();
    const otherGone = idle();
    otherGone();
    machine.left = 0;
    const drawn = ask("bar");
    await waitFor(() => !drawing.running, "the thread's end");
    // Enough for a further picture of the thread that was there.
    machine.left = PICTURE_ROOM.next;
    gone();
    expect((await drawn).kind).toBe("picture");
    expect(machine.told).toBe(2);
  } finally {
    await drawing.close();
  }
});

it("counts what a thread will take until it has loaded, and no longer", async () => {
  const folder = await mkdtemp(join(tmpdir(), "novi-charts-"));
  const [held, until] = [join(folder, "held"), join(folder, "until")];
  const module = `./held-visualizations.ts?${new URLSearchParams({ held, until })}`;
  const { hosts, idle } = machineWith(PICTURE_ROOM.first);
  const { signal } = new AbortController();
  const { pictures, counts, part } = await threadOf(module, PATIENT_DRAWING, signal, hosts);
  idle();
  try {
    const drawn = pictures.answer(part("bar"));
    await waitFor(() => existsSync(held), "the load");
    // A byte more, for another start, is a byte too much beside the thread's.
    hosts.starting(1);
    expect(hosts.short).toBe(true);
    await writeFile(until, "");
    await counts.drawingMs;
    expect(hosts.short).toBe(false);
    expect((await drawn).kind).toBe("picture");
  } finally {
    await pictures.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it("starts no thread for a sending cancelled while an idle process ends for it", async () => {
  const { hosts, idle } = machineWith(0);
  const gone = idle();
  const sending = new AbortController();
  const drawing = new Pictures(sending.signal, { limits: PATIENT_DRAWING, hosts });
  const result = await exampleOf("bar");
  const choice = { type: "bar", settings: {} };
  const asked = drawing.answer({ title: "Sales", result, choice, locale: "en" });
  expect(await settled(asked)).toBe(false);
  sending.abort(new Error("Cancelled."));
  await expect(asked).rejects.toThrow("Cancelled.");
  expect(drawing.running).toBe(false);
  gone();
});

it("starts no thread for a sending cancelled in the moment there is room", async () => {
  const { hosts } = machineWith(PICTURE_ROOM.first);
  const sending = new AbortController();
  const drawing = new Pictures(sending.signal, { limits: PATIENT_DRAWING, hosts });
  const result = await exampleOf("bar");
  const choice = { type: "bar", settings: {} };
  try {
    const asked = drawing.answer({ title: "Sales", result, choice, locale: "en" });
    // The room was found, and the drawing not begun.
    await Promise.resolve();
    sending.abort(new Error("Cancelled."));
    await expect(asked).rejects.toThrow("Cancelled.");
    expect(drawing.running).toBe(false);
  } finally {
    await drawing.close();
  }
});

it("gives no drawing once its sending is cancelled, though one is on its way", async () => {
  const folder = await mkdtemp(join(tmpdir(), "novi-charts-"));
  const drawn = join(folder, "drawn");
  const sending = new AbortController();
  const module = `./endless-visualizations.ts?${new URLSearchParams({ drawn })}`;
  const { pictures, counts, part } = await threadOf(module, PATIENT_DRAWING, sending.signal);
  try {
    const refused = expect(pictures.answer(part("telling"))).rejects.toThrow("Cancelled.");
    await counts.drawingMs;
    // Nothing the thread sends is read while this one stands still, for a minute at most.
    const still = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 12_000 && !existsSync(drawn); i++) Atomics.wait(still, 0, 0, 5);
    expect(existsSync(drawn)).toBe(true);
    sending.abort(new Error("Cancelled."));
    await refused;
  } finally {
    await pictures.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it("ends a thread that never comes to draw", async () => {
  const { startMs } = DRAWING_LIMITS;
  const limits = { startMs, drawingMs: NEVER };
  const { pictures, counts, part } = await threadOf("./held-visualizations.ts?until=never", limits);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await givenUp(pictures.answer(part("bar")), counts.startMs, startMs);
  } finally {
    vi.useRealTimers();
    await pictures.close();
  }
});

async function exampleOf(type: string) {
  const e = await registry
    .list()
    .find((d) => d.id === type)
    ?.example?.();
  if (!e) throw new Error();
  return e.result;
}

it.each([false, true])(
  "keeps each pivot column's group, measure and totals when truncated is %s",
  async (truncated) => {
    const result = { ...(await exampleOf("pivot")), truncated };
    const part = await answerPart("Shipments", result, { type: "pivot", settings: {} });
    for (const text of [part.text, part.html]) {
      for (const status of ["Delivered", "Shipped", "Paid", "Cancelled", "Total"]) {
        expect(text).toContain(`${status}, Count`);
        expect(text).toContain(`${status}, Sum of Total`);
      }
      expect(text).toContain("119,067.50");
      expect(text).toContain("150,063.85");
      expect(text).toContain("8,616");
    }
    expect(part.html).toContain("white-space:nowrap");
  },
);

it.each(["東京", "🌍", "x\u20dd"])(
  "keeps labels outside the packaged fonts in both alternatives for %s",
  async (label) => {
    const result = await exampleOf("bar");
    const show = (a: string, b: string) =>
      answerPart(
        "Sales",
        { ...result, data: [[a, b, "A", "B", "C", "D"], ...result.data.slice(1)] },
        { type: "bar", settings: {} },
      );
    const first = await show(label, "Other"),
      second = await show("Other", label);
    expect(first.answer.kind).toBe("table");
    for (const part of [first, second]) {
      expect(part.files).toEqual([]);
      expect(part.text).toContain(label);
      expect(part.html).toContain(label);
    }
    expect(first.text).not.toBe(second.text);
    expect(first.html).not.toBe(second.html);
  },
);

it("bounds each table cell before collecting the row", async () => {
  const example = await exampleOf("bar");
  const large = "A".repeat(5000);
  const { answer, text, html } = await answerPart(
    "Sales",
    { ...example, data: [[large, "B", "C", "D", "E", "F"], ...example.data.slice(1)] },
    { type: "table", settings: {} },
  );
  expect(JSON.stringify(answer).length).toBeLessThan(8192);
  expect(text).toMatch(/did not fit|too long/);
  expect(html).toMatch(/did not fit|too long/);
});

it("marks a wide table excerpt and omits numbers too wide to read intact", async () => {
  const result = await exampleOf("pivot");
  const wide = "1".repeat(80);
  const part = await answerPart(
    "Report",
    {
      ...result,
      data: [Array.from({ length: result.rowCount }, () => wide), ...result.data.slice(1)],
    },
    { type: "table", settings: {} },
  );
  for (const body of [part.text, part.html]) {
    expect(body).toContain("Only some columns");
    expect(body).not.toContain(wide);
    expect(body).toContain("too long");
    expect(body).toContain("Open in Novi");
  }
});

it.each([1, 6, 12])("matches the totals to the displayed groups for %i measures", async (n) => {
  const result = await exampleOf("pivot");
  const count = result.columns[2];
  const values = result.data[2];
  if (!count || !values) throw new Error();
  const columns = Array.from({ length: n }, (_, i) => ({
    ...count,
    name: `count_${i}`,
    displayName: `Count ${i}`,
  }));
  const part = await answerPart(
    "Shipments",
    {
      ...result,
      columns: [...result.columns.slice(0, 2), ...columns],
      data: [...result.data.slice(0, 2), ...columns.map(() => values)],
    },
    { type: "pivot", settings: {} },
  );
  for (const body of [part.html, part.text]) {
    expect(body).toContain("Delivered, Count 0");
    expect(body).toContain("Total, Count 0");
    expect(body).toContain("8,616");
    if (n > 1) expect(body).toContain("Only some columns");
  }
});

it("keeps what named a chart its fonts cannot draw, and says why it is a table", async () => {
  const result = await exampleOf("bar");
  const show = (title: string, description = "Orders not cancelled") =>
    answerPart("Sales", result, { type: "bar", settings: { title, description } });
  const tokyo = await show("東京");
  const osaka = await show("大阪");
  expect(tokyo.answer).toMatchObject({ kind: "table", title: "東京" });
  for (const [part, name] of [
    [tokyo, "東京"],
    [osaka, "大阪"],
  ] as const) {
    expect(part.files).toEqual([]);
    for (const body of [part.text, part.html]) {
      expect(body).toContain(name);
      expect(body).toContain("Orders not cancelled");
      expect(body).toMatch(/shown as a table/i);
    }
  }
  expect(tokyo.text).not.toBe(osaka.text);
  // A description alone can hold what the fonts lack.
  const described = await show("Sales by city", "東京を除く");
  expect(described.text).toContain("Sales by city");
  expect(described.text).toContain("東京を除く");
  // A table chosen as one needs no such words.
  const table = await answerPart("Sales", result, { type: "table", settings: {} });
  expect(table.text).not.toMatch(/shown as a table/i);
});

it("shows the columns the chart was drawn from, by the names it gave them", async () => {
  const example = await exampleOf("bar");
  const [category, amount] = example.columns;
  if (!category || !amount) throw new Error();
  const rows = Array.from({ length: example.rowCount }, (_, i) => `東京 ${i}`);
  const result: ResultSet = {
    ...example,
    columns: [
      { ...category, name: "first", displayName: "First" },
      { ...category, name: "second", displayName: "Second" },
      { ...category, name: "third", displayName: "Third" },
      { ...category, name: "city", displayName: "City" },
      { ...amount, name: "a", displayName: "Amount A" },
      { ...amount, name: "b", displayName: "Amount B" },
    ],
    data: [
      ...[0, 1, 2].map(() => rows.map((_, i) => `plain ${i}`)),
      rows,
      example.data[1] ?? [],
      example.data[1] ?? [],
    ],
  };
  const settings = {
    x: "city",
    y: ["a", "b"],
    columns: { a: { title: "Paid" } },
    seriesSettings: { b: { title: "Refunded" } },
  };
  const { answer } = await answerPart("Sales", result, { type: "bar", settings });
  if (answer.kind !== "table") throw new Error(answer.kind);
  expect(answer.lines[0]).toEqual(["City", "Paid", "Refunded"]);
  expect(answer.lines[1]?.[0]).toBe("東京 0");
  // Text in a column the chart does not show takes no picture away.
  const elsewhere = { ...result, data: [rows, ...result.data.slice(1, 3), result.data[0] ?? []] };
  const other = { ...elsewhere, data: [...elsewhere.data, ...result.data.slice(4)] };
  expect((await answerPart("Sales", other, { type: "bar", settings })).answer.kind).toBe("picture");
});

it("writes a pivot too wide for its grid as its rows, saying why", async () => {
  const example = await exampleOf("pivot");
  const [down, across, count] = example.columns;
  if (!down || !across || !count) throw new Error();
  const statuses = Array.from({ length: 1025 }, (_, i) => `Status ${i + 1}`);
  const result: ResultSet = {
    ...example,
    columns: [{ ...down, encoding: "string" }, { ...across, encoding: "string" }, count],
    data: [statuses.map(() => "Books"), statuses, statuses.map(() => 7)],
    rowCount: statuses.length,
  };
  const part = await answerPart("Shipments", result, {
    type: "pivot",
    settings: { rows: down.name, pivot: across.name, measures: [count.name], totals: false },
  });
  if (part.answer.kind !== "table") throw new Error("Expected a table.");
  expect(part.answer.lines.slice(1, 3)).toEqual([
    ["Books", "Status 1", "7"],
    ["Books", "Status 2", "7"],
  ]);
  for (const body of [part.text, part.html]) {
    expect(body).toContain("Too many columns for a pivot, so its rows are shown as a table.");
  }
});
