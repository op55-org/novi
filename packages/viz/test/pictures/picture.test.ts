import { NoviError, type ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  builtinVisualizations,
  checkPicture,
  createVisualizationRegistry,
  drawPicture,
  drawsAsPicture,
  drawWith,
  type ElementRenderer,
  escapeText,
  noticeTexts,
  PICTURE_SIZE,
  type StoredSettings,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../src/index.ts";

/**
 * Every visualization in the registry written as a picture over the
 * example it brings, in both modes: the files hold the drawing, its title,
 * and its notices as text a reader sees, and nothing that runs or loads.
 */

const registry = createVisualizationRegistry(builtinVisualizations());
const NAME = "Revenue by category";

const examples = await Promise.all(
  registry.list().map(async (definition) => {
    const example = await definition.example?.();
    if (example === undefined) throw new Error(`${definition.id} brings no example.`);
    return { definition, example, implementation: await registry.load(definition.id) };
  }),
);

/** The page's words: English. */
function picture(
  implementation: VisualizationImplementation,
  type: string,
  result: ResultSet,
  settings: StoredSettings,
  theme: "light" | "dark" = "light",
  title = NAME,
) {
  return drawPicture(implementation, type, result, settings, { title, theme, locale: "en-US" });
}

describe("a picture of every visualization", () => {
  for (const { definition, example, implementation } of examples) {
    const settings = example.settings ?? {};
    const drawn = drawWith(implementation, definition.id, example.result, settings, {
      timeZone: example.result.timeZone,
      locale: "en-US",
      width: PICTURE_SIZE.width,
      height: PICTURE_SIZE.height,
      mode: "static",
      theme: "light",
    });
    if (!drawsAsPicture(drawn.drawing)) {
      it(`${definition.id}: is not written as a picture, saying why`, () => {
        expect(["grid", "pivot"]).toContain(drawn.drawing.kind);
        expect(() => picture(implementation, definition.id, example.result, settings)).toThrow(
          /A table is not written as a picture/,
        );
      });
      continue;
    }
    for (const theme of ["light", "dark"] as const) {
      it(`${definition.id}: is written in the ${theme} mode, with its title`, () => {
        const written = picture(implementation, definition.id, example.result, settings, theme);
        expect(written.width).toBe(PICTURE_SIZE.width);
        expect(written.height).toBeGreaterThanOrEqual(PICTURE_SIZE.height);
        expect(wellFormed(written.svg)).toEqual([]);
        expect(active(written.svg)).toEqual([]);
        const root = /^<svg\b[^>]*>/.exec(written.svg)?.[0] ?? "";
        expect(root).toContain(`width="${written.width}" height="${written.height}"`);
        // Painted on the mode's surface, with its title over the drawing as text.
        expect(written.svg).toContain(`fill="${theme === "light" ? "#ffffff" : "#14232a"}"`);
        expect(outerTexts(written.svg)[0]).toBe(NAME);
        expect(written.svg).toContain(`<title>${NAME}</title>`);
      });
    }
    it(`${definition.id}: says each of its notices under the drawing, as text a reader sees`, () => {
      // A title saved as a number cannot be used: every visualization says so.
      const wrong = { ...settings, title: 7, description: 8 };
      const written = picture(implementation, definition.id, example.result, wrong);
      const said = noticeTexts(written.notices);
      expect(said.length).toBeGreaterThan(0);
      expect(said).toContain("Title could not be used as saved; it is left empty.");
      const shown = outerTexts(written.svg).join(" ");
      for (const text of said) expect(shown).toContain(text);
    });
  }
});

describe("a picture of what a chart draws besides one series a measure", () => {
  const context = {
    timeZone: "UTC",
    locale: "en-US",
    width: PICTURE_SIZE.width,
    height: PICTURE_SIZE.height,
    mode: "static",
    theme: "light",
  } as const;

  it("names each pair of a measure and a value of the split in its legend", async () => {
    const bar = await registry.load("bar");
    const result = fixtures.revenueAndCostByMonthAndRegion();
    const drawn = drawWith(bar, "bar", result, {}, context);
    if (drawn.drawing.kind !== "chart") throw new Error(`A ${drawn.drawing.kind} is drawn.`);
    // Revenue and cost, each of North and South.
    const labels = drawn.drawing.series.map((series) => series.label);
    expect(labels).toHaveLength(4);
    const written = picture(bar, "bar", result, {});
    expect(wellFormed(written.svg)).toEqual([]);
    expect(active(written.svg)).toEqual([]);
    for (const label of labels) expect(written.svg).toContain(`>${escapeText(label)}<`);
  });

  it("writes none of a pivot table, whichever value its cells take", async () => {
    const pivot = await registry.load("pivot");
    expect(() => picture(pivot, "pivot", fixtures.latestOrderByChannelAndCategory(), {})).toThrow(
      /A table is not written as a picture/,
    );
  });
});

describe("static picture markup", () => {
  const svg = "http://www.w3.org/2000/svg";
  const html = "http://www.w3.org/1999/xhtml";
  const xlink = "http://www.w3.org/1999/xlink";
  it.each([
    ...["iframe", "img", "meta", "object", "embed", "video", "form"].flatMap((tag) => [
      `<h:${tag} xmlns:h="${html}" src="https://example.org"/>`,
      `<${tag} xmlns="${html}" src="https://example.org"/>`,
    ]),
    "<unknown/>",
    `<s:rect xmlns:s="${svg}"/>`,
    `<rect xmlns="${html}"/>`,
    `<g xmlns:xlink="${html}"/>`,
    `<g xmlns:other="${xlink}"/>`,
    `<g xmlns="${xlink}"/>`,
    `<g xmlns:xlink="${svg}"/>`,
    '<g xmlns="http://www.w3.org/2000/svg/"/>',
    '<rect xmlns = "http://www.w3.org/1999/xht&#109;l"/>',
  ])("refuses elements and namespaces outside a static drawing: %s", (element) => {
    expect(() => checkPicture(`<svg xmlns="${svg}">${element}</svg>`)).toThrow(/cannot hold/);
  });
  it("leaves discussion of markup in a label alone", () => {
    checkPicture(
      `<svg xmlns="${svg}" xmlns:xlink="${xlink}"><text y="20">&lt;script&gt; url(x) href=y @import</text><g aria-label="see url(reports) @import onload=x"><rect width="4" height="4"/></g></svg>`,
    );
  });
  it("uses only static elements across the registry and map layers", () => {
    const elements = new Set<string>();
    const grids = new Set<string>();
    for (const { definition, implementation, example } of examples) {
      const variants: StoredSettings[] = [example.settings ?? {}];
      if (definition.id === "map") {
        for (const size of [null, "count"])
          for (const color of [null, "city"])
            for (const showBaseMap of [true, false])
              variants.push({ size, color, showBaseMap, name: "city", legend: "top" });
      }
      for (const settings of variants) {
        const { drawing } = drawWith(implementation, definition.id, example.result, settings, {
          timeZone: example.result.timeZone,
          locale: "en",
          width: PICTURE_SIZE.width,
          height: PICTURE_SIZE.height,
          mode: "static",
          theme: "light",
        });
        if (!drawsAsPicture(drawing)) {
          grids.add(drawing.kind);
          continue;
        }
        const { svg } = picture(implementation, definition.id, example.result, settings);
        for (const [, name] of svg.matchAll(/<([^/\s>]+)/g)) if (name) elements.add(name);
      }
    }
    expect(grids).toEqual(new Set(["grid", "pivot"]));
    expect(elements).toContain("svg");
    for (const name of elements) expect(() => checkPicture(`<${name}/>`), name).not.toThrow();
  });
});

describe("the words of a picture", () => {
  const bar = examples.find((entry) => entry.definition.id === "bar");
  if (bar === undefined) throw new Error("No bar chart.");
  const { implementation, example } = bar;

  it.each([
    "Sales online = 5",
    "curl(7) calls",
    "see url(reports)",
    "@import duty",
    "control \u0000\u0008 characters",
    '<image href="/tmp/file"/>',
  ])("keeps ordinary words and escaped markup as text: %s", (name) => {
    const result = fixtures.makeResult(
      [
        { name: "category", baseType: "string" },
        { name: "total", baseType: "integer", kind: "aggregation" },
      ],
      [
        [name, 4],
        ["plain", 3],
      ],
    );
    const written = picture(implementation, "bar", result, {}, "light", name);
    expect(written.svg).toContain(escapeText(name));
    expect(written.svg).not.toContain("\u0000");
    expect(written.svg).not.toContain("\u0008");
    expect(wellFormed(written.svg)).toEqual([]);
  });

  it("writes text from a person or a database as text, never as markup", () => {
    const name = `Sales </text><script>alert(1)</script> & "more" \u0007'`;
    const written = picture(implementation, "bar", example.result, {}, "light", name);
    expect(written.svg).not.toContain("<script");
    expect(active(written.svg)).toEqual([]);
    expect(wellFormed(written.svg)).toEqual([]);
    expect(written.svg).toContain(
      "Sales &lt;/text&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;more&quot; &#39;",
    );
  });

  it("says last the instant its data is of, in the result's zone: the copy's for a source Novi copies", () => {
    const at = { ...example.result, computedAt: "2026-03-02T09:05:00.000Z", fromCache: true };
    const live = outerTexts(
      picture(implementation, "bar", { ...at, timeZone: "Europe/Stockholm" }, {}).svg,
    );
    expect(live.at(-1)).toBe("Data as of Mar 2, 2026, 10:05 AM GMT+1");
    const copied = picture(
      implementation,
      "bar",
      { ...at, timeZone: "UTC", asOf: "2026-03-01T23:00:00.000Z" },
      {},
    );
    expect(outerTexts(copied.svg).at(-1)).toBe("Data as of Mar 1, 2026, 11:00 PM UTC");
    expect(copied.svg).toContain("<desc>");
    expect(copied.svg).toMatch(/<desc>[^<]*Data as of Mar 1, 2026, 11:00 PM UTC<\/desc>/);
  });

  it("takes the title and the description the settings give over the page's name", () => {
    const written = picture(implementation, "bar", example.result, {
      title: "Orders this year",
      description: "Paid and refunded",
    });
    const texts = outerTexts(written.svg);
    expect(texts.slice(0, 2)).toEqual(["Orders this year", "Paid and refunded"]);
    expect(texts).not.toContain(NAME);
    // The chart draws no title of its own beside the picture's.
    expect(written.svg.match(/Orders this year/g)).toHaveLength(2);
  });

  it("wraps a long title to the picture's width, and cuts it short past three lines", () => {
    const long = Array.from({ length: 80 }, (_, index) => `word${index}`).join(" ");
    const written = picture(implementation, "bar", example.result, {}, "light", long);
    const title = outerTexts(written.svg).filter((text) => text.startsWith("word"));
    expect(title).toHaveLength(3);
    expect(title[2]?.endsWith("…")).toBe(true);
  });

  it("grows taller where its notices need room, and keeps the drawing's", () => {
    // Every saved setting of the wrong kind is said, one by one.
    const many: StoredSettings = {
      title: 1,
      description: 2,
      xTitle: 3,
      yTitle: 4,
      showXAxis: 5,
      showYAxis: 6,
      yScale: 7,
      labels: 8,
      legend: 9,
      goalLabel: 10,
    };
    const written = picture(implementation, "bar", example.result, many);
    const shown = outerTexts(written.svg).join(" ");
    for (const text of noticeTexts(written.notices)) expect(shown).toContain(text);
    expect(written.height).toBeGreaterThanOrEqual(PICTURE_SIZE.height);
    const nested = /<svg x="\d+" y="(\d+)" width="\d+" height="(\d+)"/.exec(written.svg);
    expect(Number(nested?.[2])).toBeGreaterThanOrEqual(280);
  });

  it("says its notices in a quiet color that holds contrast on its surface", () => {
    for (const [theme, surface] of [
      ["light", "#ffffff"],
      ["dark", "#14232a"],
    ] as const) {
      const written = picture(implementation, "bar", example.result, { title: 7 }, theme);
      const notice = /<text [^>]*fill="(#[0-9a-f]{6})"[^>]*>Title could not be used/.exec(
        written.svg,
      );
      expect(notice).not.toBeNull();
      expect(contrast(notice?.[1] ?? "", surface)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("a visualization that draws itself", () => {
  const ROWS = (): ResultSet => fixtures.revenueByCategory();

  function drawing(toSVG: ElementRenderer["toSVG"]): VisualizationImplementation {
    return {
      panel: { sections: [] },
      resolve: () => ({ settings: { title: "" }, issues: [] }),
      build: ({ result }) => ({
        kind: "element",
        renderer: { mount: () => ({ update() {}, destroy() {} }), ...(toSVG ? { toSVG } : {}) },
        truncated: result.truncated,
      }),
    };
  }
  const definition = (implementation: VisualizationImplementation): VisualizationDefinition => ({
    id: "own",
    name: "Own",
    icon: [],
    group: { id: "own", label: "Own" },
    suitability: () => ({ fits: true, score: 1 }),
    load: async () => implementation,
  });

  it("is written with what its renderer writes, in its box of the picture", async () => {
    const own = drawing(
      ({ width, height }) =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><text x="4" y="20">Kitchen</text></svg>`,
    );
    const implementation = await definition(own).load();
    const written = picture(implementation, "own", ROWS(), {});
    expect(written.svg).toContain(">Kitchen</text>");
    expect(wellFormed(written.svg)).toEqual([]);
  });

  it("is not written where its renderer writes no SVG", async () => {
    const implementation = await definition(drawing(undefined)).load();
    expect(() => picture(implementation, "own", ROWS(), {})).toThrow(NoviError);
  });

  it("is refused where what it writes would run or load something", async () => {
    for (const bad of [
      '<image href="/tmp/image.png"/>',
      '<image xlink:href="file:///tmp/image.svg"/>',
      '<use href="/tmp/image.svg#id"/>',
      '<pattern href="https://example.org/x"/>',
      '<!DOCTYPE svg [<!ENTITY file SYSTEM "/tmp/x">]>',
      '<style>@import "remote"</style>',
      '<rect title=">" onload="run()"/>',
      '<script>alert("x")</script>',
      '<rect onclick="alert(1)" width="1" height="1"/>',
      '<image href="https://example.com/a.png" width="1" height="1"/>',
      '<foreignObject width="1" height="1"><p>Hi</p></foreignObject>',
      '<rect fill="url(https://example.com/x)" width="1" height="1"/>',
    ]) {
      const own = drawing(() => `<svg xmlns="http://www.w3.org/2000/svg">${bad}</svg>`);
      const implementation = await definition(own).load();
      expect(() => picture(implementation, "own", ROWS(), {}), bad).toThrow(
        /cannot hold, so it is not written/,
      );
    }
  });
});

/** The text of a picture outside the drawing's own document: its title, a tile's words, and its notices. */
function outerTexts(svg: string): string[] {
  let depth = 0;
  const texts: string[] = [];
  for (const match of svg.matchAll(/<(\/?)(svg|text)\b[^>]*>([^<]*)/g)) {
    const [, closing, tag, content] = match;
    if (tag === "svg") depth += closing ? -1 : 1;
    else if (!closing && depth === 1) texts.push(unescaped(content ?? ""));
  }
  return texts;
}

function unescaped(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

/** What would run or load when the file is opened: none of it may be there. */
function active(svg: string): string[] {
  const found: string[] = [];
  if (/<script\b/i.test(svg)) found.push("a script");
  if (/<style\b|\sstyle=/i.test(svg)) found.push("a style");
  if (/<foreignObject\b/i.test(svg)) found.push("embedded HTML");
  if (/\son[a-z]+=/i.test(svg)) found.push("an event attribute");
  if (/href=["'](?!#|data:image\/)/i.test(svg)) found.push("a link elsewhere");
  if (/url\((?!#)/i.test(svg)) found.push("a url elsewhere");
  return found;
}

/** Faults of an XML document's tags: each opened is closed in order, and no text holds a bare `<` or `&`. */
function wellFormed(svg: string): string[] {
  const faults: string[] = [];
  const open: string[] = [];
  const tags = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g;
  let at = 0;
  for (const match of svg.matchAll(tags)) {
    const between = svg.slice(at, match.index);
    if (/[<]|&(?!(amp|lt|gt|quot|#\d+);)/.test(between))
      faults.push(`bad text: ${between.slice(0, 40)}`);
    at = (match.index ?? 0) + match[0].length;
    const [, closing, name, , self] = match;
    if (self) continue;
    if (closing) {
      if (open.pop() !== name) faults.push(`</${name}> closes nothing open`);
    } else open.push(name ?? "");
  }
  if (at !== svg.length) faults.push("text after the document");
  if (open.length > 0) faults.push(`left open: ${open.join(", ")}`);
  return faults;
}

/** WCAG's contrast ratio of two hex colors. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((at) => {
      const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (bl ?? 0);
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}
