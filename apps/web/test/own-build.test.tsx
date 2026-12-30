import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLOSED_LINK,
  call,
  col,
  newId,
  type PublicPage,
  type StructuredQuery,
  visitorRoutes as visit,
} from "@novi/core";
import { BUILTIN_FUNCTIONS, createFunctionRegistry } from "@novi/query";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draftOf } from "../src/features/questions/draft.ts";
import { column, resultOf } from "./dashboards/harness.tsx";
import { cube } from "./own-build/functions.ts";
import { datasource, ordersQuery } from "./questions/fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion, withDraft } from "./questions/harness.tsx";
import { useBoxes } from "./visualization/harness.tsx";
import { ok, refuse, Wire } from "./wire.ts";

/**
 * The web app of a build of one's own (`own-build/`): the app and the page
 * a public link opens, each started by an entry that imports nothing of the
 * web app but what it exports, with a chart and a function of the build's.
 */

/** The apps an entry started, which run on as in a browser until a test's end takes them down. */
const started = vi.hoisted((): Root[] => []);
vi.mock("react-dom/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-dom/client")>();
  return {
    ...real,
    createRoot: (...args: Parameters<typeof real.createRoot>) => {
      const root = real.createRoot(...args);
      started.push(root);
      return root;
    },
  };
});

const functions = createFunctionRegistry([...BUILTIN_FUNCTIONS, cube]);

/** The orders of each status, their totals cubed. */
const cubedByStatus: StructuredQuery = {
  ...ordersQuery(),
  stages: [
    {
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "cubed", expr: call("sum", [call("cube", [col("total")])]) }],
    },
  ],
};
const answer = () =>
  resultOf(
    [
      column("status", "Status", "breakout", "string"),
      column("cubed", "Sum of cube of Total", "aggregation", "integer"),
    ],
    [
      ["Paid", 3],
      ["Held", 1],
    ],
  );

function shop() {
  const api = new FakeQuestionApi();
  api.functions = functions;
  api.datasource = { ...datasource, functions: functions.list().map((def) => def.name) };
  api.answer = answer;
  return api;
}

/** What the chart drawn in `place` reads out for its first dot, reached by the keyboard. */
async function firstDot(place: HTMLElement): Promise<string> {
  const figure = await waitFor(() => {
    const found = place.querySelector<HTMLElement>(".viz-chart [role=figure]");
    if (found === null) throw new Error("No chart was drawn.");
    return found;
  });
  figure.focus();
  await userEvent.setup().keyboard("{ArrowRight}");
  return waitFor(() => {
    const said = [...place.querySelectorAll(".viz-chart [aria-live]")]
      .map((live) => live.textContent)
      .join(" ")
      .trim();
    if (said === "") throw new Error("The chart said nothing.");
    return said;
  });
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
});
afterEach(() => {
  vi.unstubAllGlobals();
  // What such an app asks for as it goes reaches nothing.
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("The test is over.")));
  // What a test rendered or started goes before the page it stands in.
  cleanup();
  act(() => {
    for (const root of started.splice(0)) {
      root.unmount();
      // The public page still hears that the address changed, and would draw itself again.
      root.render = () => {};
    }
  });
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});

describe("a build's web app", () => {
  useBoxes(1200, 800);

  it("is written with what the web app exports, and nothing else of it", async () => {
    const folder = join(dirname(fileURLToPath(import.meta.url)), "own-build");
    const imports: string[] = [];
    for (const file of await readdir(folder)) {
      const text = await readFile(join(folder, file), "utf8");
      for (const match of text.matchAll(/(?:from|import) "([^"]+)"/g)) imports.push(match[1] ?? "");
    }
    const novi = imports.filter((name) => /^(@novi\/|\.)/.test(name));
    const allowed = /^(@novi\/(core|query|viz|web\/(app|no-eval|public))|\.\/[a-z-]+\.ts)$/;
    expect(novi.filter((name) => !allowed.test(name))).toEqual([]);
    expect(novi).toEqual(expect.arrayContaining(["@novi/web/app", "@novi/web/public"]));
  });

  it("offers a function of its own in formulas, says it in words, and runs it", async () => {
    const api = shop();
    openQuestion(api, withDraft("/question/new", draftOf(cubedByStatus)));
    const user = userEvent.setup();
    const measure = await screen.findByRole("button", { name: /^Measure: Sum of cube of Total/ });
    expect(measure.getAttribute("aria-label") ?? "").not.toContain("has a problem");
    await vi.waitFor(() => expect(api.runs.at(-1)?.query).toEqual(cubedByStatus));

    await user.click(await screen.findByRole("button", { name: "Add another measure" }));
    const popover = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(popover).getByRole("option", { name: "Formula" }));
    await user.keyboard("cu");
    const list = await screen.findByRole("listbox", { name: "Columns and functions" });
    expect(within(list).getByRole("option", { name: /^cube/ })).toBeDefined();
  });

  it("starts with its charts and functions", async () => {
    const api = shop();
    const id = newId();
    api.questions.set(id, {
      ...savedQuestion(id, "Cubed", cubedByStatus),
      visualization: { type: "dot-plot", settings: {} },
    });
    vi.stubGlobal("fetch", api.fetch);
    window.history.replaceState(null, "", `/question/${id}`);
    await act(async () => {
      await import("./own-build/main.tsx");
    });
    expect(await firstDot(document.body)).toContain("Sum of cube of Total: 3 at Paid");
    expect(screen.getByRole("button", { name: "Visualization: Dot plot" })).toBeDefined();
    expect(screen.queryByText(/There is no function/)).toBeNull();
  });

  it("draws its charts on a public page", async () => {
    const cardId = newId();
    const page: PublicPage = {
      publicationId: newId(),
      kind: "dashboard",
      timeZone: "UTC",
      name: "Orders",
      tabs: [],
      parameters: [],
      cards: [
        {
          id: cardId,
          kind: "question",
          title: "Cubed",
          visualization: { type: "dot-plot", settings: {} },
          x: 0,
          y: 0,
          w: 6,
          h: 4,
          tabId: null,
          filters: [],
        },
      ],
    };
    vi.stubGlobal("IntersectionObserver", undefined);
    const wire = new Wire(({ path, body }) => {
      if (path === visit.page.path) return ok(page);
      if (path === visit.run.path && body?.cardId === cardId)
        return ok({ type: "result", result: answer() });
      return refuse(404, "not-found", CLOSED_LINK);
    });
    vi.stubGlobal("fetch", wire.fetch);
    window.history.replaceState(null, "", "/public#novi_pub_test");
    await act(async () => {
      await import("./own-build/public.tsx");
    });
    const card = await screen.findByRole("region", { name: "Cubed" });
    expect(await firstDot(card)).toContain("Sum of cube of Total: 3 at Paid");
  });
});
