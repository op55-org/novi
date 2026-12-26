import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pictureFileName } from "../../src/features/visualization/drawing/picture.ts";
import {
  Visualization,
  type VisualizationPicture,
  type VisualizationRendered,
} from "../../src/features/visualization/index.ts";
import {
  registry,
  renderWithRegistry,
  useBoxes,
  useCanvases,
  useConsoleRecorder,
} from "./harness.tsx";

/**
 * The drawing on screen as a picture: offered for what can be one, by the
 * registry alone, and saved as a file named after the question, holding
 * the title and what the drawing says of itself.
 */

/** Files handed to the browser to save, by name. */
function useSaved(): { files: { name: string; blob: Blob }[] } {
  const saved = { files: [] as { name: string; blob: Blob }[] };
  const blobs = new Map<string, Blob>();
  beforeEach(() => {
    saved.files.length = 0;
    let count = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      const address = `blob:saved-${count++}`;
      if (blob instanceof Blob) blobs.set(address, blob);
      return address;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      const blob = blobs.get(this.href);
      if (blob) saved.files.push({ name: this.download, blob });
    });
  });
  afterEach(() => vi.restoreAllMocks());
  return saved;
}

/** A result drawn as `type` with `settings`; resolves with the picture it offers, once drawn. */
async function offered(
  type: string,
  example: { result: import("@novi/core").ResultSet; settings?: Record<string, never> | object },
  props: { showTable?: boolean; label?: string } = {},
) {
  const onPicture = vi.fn<(picture: VisualizationPicture | null) => void>();
  const onRender = vi.fn<(rendered: VisualizationRendered) => void>();
  const view = renderWithRegistry(
    <div style={{ width: 640, height: 400 }}>
      <Visualization
        run={{ status: "done", result: example.result }}
        type={type}
        settings={(example.settings ?? {}) as Record<string, never>}
        label={props.label ?? "Revenue & <orders>"}
        showTable={props.showTable}
        onRender={onRender}
        onPicture={onPicture}
      />
    </div>,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  const kind = onRender.mock.calls[0]?.[0].kind;
  // A picture is given once the drawing is made; a table gives none.
  if (kind !== "grid" && kind !== "pivot") {
    await waitFor(() => expect(onPicture.mock.calls.at(-1)?.[0] ?? null).not.toBeNull());
  }
  return { picture: onPicture.mock.calls.at(-1)?.[0] ?? null, onPicture, view, onRender };
}

describe("a picture of the drawing on screen", () => {
  useBoxes();
  useCanvases();
  const console = useConsoleRecorder();
  const saved = useSaved();

  const examples = registry.list().map((definition) => [definition.id, definition] as const);

  it.each(examples)(
    "%s draws its example with nothing on the console, and offers a picture where it can be one",
    async (type, definition) => {
      const example = await definition.example?.();
      if (example === undefined) throw new Error("It brings no example.");
      const { picture, onRender } = await offered(type, example);
      expect(onRender.mock.calls[0]?.[0].type).toBe(type);
      expect(screen.queryByText("Novi could not draw this visualization")).toBeNull();
      expect(console.messages).toEqual([]);
      const kind = onRender.mock.calls[0]?.[0].kind;
      if (kind === "grid" || kind === "pivot") {
        expect(picture).toBeNull();
        return;
      }
      if (picture === null) throw new Error(`A ${kind} offers no picture.`);
      await picture.save("svg");
      expect(saved.files.map((file) => file.name)).toEqual(["Revenue & orders.svg"]);
      const file = saved.files[0]?.blob;
      expect(file?.type).toBe("image/svg+xml");
      const svg = (await file?.text()) ?? "";
      const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
      expect(parsed.querySelector("parsererror")).toBeNull();
      expect(parsed.documentElement.getAttribute("width")).toBe("960");
      // The name is written as text, and nothing in the file runs.
      expect(svg).toContain("<title>Revenue &amp; &lt;orders&gt;</title>");
      expect(parsed.querySelectorAll("script, foreignObject, style")).toHaveLength(0);
      expect(console.messages).toEqual([]);
    },
  );

  it("offers none for the table view, and one again for the chart", async () => {
    const bar = await registry.get("bar")?.example?.();
    if (bar === undefined) throw new Error("No bar example.");
    const { picture } = await offered("bar", bar, { showTable: true });
    expect(picture).toBeNull();
    const shown = await offered("bar", bar);
    expect(shown.picture).not.toBeNull();
  });

  it("says its notices in the picture as text a reader sees", async () => {
    const bar = await registry.get("bar")?.example?.();
    if (bar === undefined) throw new Error("No bar example.");
    const { picture } = await offered("bar", { result: bar.result, settings: { title: 7 } });
    await picture?.save("svg");
    const svg = (await saved.files[0]?.blob.text()) ?? "";
    const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
    const texts = [...parsed.documentElement.children]
      .filter((element) => element.tagName.toLowerCase() === "text")
      .map((element) => element.textContent);
    expect(texts).toContain("Title could not be used as saved; it is left empty.");
  });

  it("is drawn in the mode on screen", async () => {
    const pie = await registry.get("pie")?.example?.();
    if (pie === undefined) throw new Error("No pie example.");
    document.documentElement.dataset.theme = "dark";
    try {
      const { picture } = await offered("pie", pie);
      await picture?.save("svg");
      const svg = (await saved.files[0]?.blob.text()) ?? "";
      expect(svg).toMatch(
        /^<svg[^>]*>(<title>[^<]*<\/title>)?(<desc>[^<]*<\/desc>)?<rect [^>]*fill="#14232a"/,
      );
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });

  it("says so where the browser cannot draw it as PNG", async () => {
    const bar = await registry.get("bar")?.example?.();
    if (bar === undefined) throw new Error("No bar example.");
    const { picture } = await offered("bar", bar);
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    await expect(picture?.save("png")).rejects.toThrow(/could not draw the picture as PNG/);
    expect(saved.files).toEqual([]);
  });
});

describe("a picture's file name", () => {
  it("is the question's name, without what file systems refuse", () => {
    expect(pictureFileName("Revenue by month", "png")).toBe("Revenue by month.png");
    expect(pictureFileName('a/b\\c:d*e?f"g<h>i|j\u0007k', "svg")).toBe("a b c d e f g h i j k.svg");
    expect(pictureFileName("  ", "svg")).toBe("Chart.svg");
    expect(pictureFileName("x".repeat(300), "svg")).toBe(`${"x".repeat(120)}.svg`);
  });
});
