import { fileURLToPath } from "node:url";
import type { ResultSet, Visualization } from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawPicture,
  drawsAsPicture,
  drawVisualization,
} from "@novi/viz";
import { Resvg } from "@resvg/resvg-js";
import { afterAll, expect, it } from "vitest";
import { emailMessage } from "../src/channels/email-message.ts";
import { rasterize } from "../src/subscriptions/draw.ts";
import { Pictures } from "../src/subscriptions/pictures.ts";

const pictures = new Pictures(new AbortController().signal);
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

it("keeps XML controls and apparent markup in a category out of the drawing", async () => {
  const example = await registry
    .list()
    .find((d) => d.id === "bar")
    ?.example?.();
  if (!example) throw new Error();
  const title = 'control \u0000\u0008 </text><image href="/tmp/report.png"/> online = 1';
  const changed = {
    ...example.result,
    data: [
      Array.from({ length: example.result.rowCount }, (_, i) => `${title} ${i}`),
      ...example.result.data.slice(1),
    ],
  };
  const part = await answerPart(title, changed, { type: "bar", settings: {} });
  expect(part.file?.content.length).toBeGreaterThan(1000);
  expect(part.html).not.toContain("<image");
  const other = new Pictures(new AbortController().signal);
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
