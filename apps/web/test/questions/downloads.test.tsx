import type { StructuredQuery } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endRequests } from "../../src/api/index.ts";
import { downloadRun } from "../../src/features/runs/download.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * What the pipeline offers, on the question page as on a dashboard's
 * cards: every row as a file, of the saved question or of the draft as it
 * stands; a run that waits for a place says so; Refresh asks past the
 * cache.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  // The browser is handed the file through an object URL.
  URL.createObjectURL = vi.fn(() => "blob:novi");
  URL.revokeObjectURL = vi.fn();
});

const ID = "0193b000-0000-7000-8000-00000000b301";

function shop(answer = resultOf([column("count", "Count", "aggregation", "integer")], [[42]])) {
  const api = new FakeQuestionApi();
  const counted: StructuredQuery = {
    ...ordersQuery(),
    stages: [{ aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] }],
  };
  api.questions.set(ID, savedQuestion(ID, "Order count", counted));
  api.answer = () => answer;
  return api;
}

async function download(user: ReturnType<typeof userEvent.setup>, format: "CSV" | "JSON lines") {
  const answer = screen.getByRole("region", { name: "Answer" });
  await user.click(within(answer).getByRole("button", { name: "Download" }));
  const menu = await screen.findByRole("menu");
  expect(await within(menu).findByText("Download up to 1,000,000 rows")).toBeDefined();
  await user.click(within(menu).getByRole("menuitem", { name: format }));
}

describe("downloading a question's rows", () => {
  useBoxes(1200, 800);

  it("downloads the saved question by its route, and a draft as the query it is", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await download(user, "CSV");
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]).toEqual({
      path: `/api/v1/questions/${ID}/download`,
      body: { format: "csv", revision: 1 },
    });

    // A change makes a draft: its rows are the query's as it stands.
    await user.click(screen.getByRole("button", { name: "Limit the rows" }));
    const editor = await screen.findByRole("dialog", { name: "Row limit" });
    await user.click(within(editor).getByRole("button", { name: "10 rows" }));
    await screen.findByRole("button", { name: "Save changes" });
    await waitFor(() => expect(api.runs.at(-1)?.query?.stages[0]?.limit).toBe(10));
    await download(user, "JSON lines");
    await waitFor(() => expect(api.downloads).toHaveLength(2));
    expect(api.downloads[1]?.path).toBe("/api/v1/queries/download");
    expect(api.downloads[1]?.body).toMatchObject({
      format: "jsonl",
      query: { stages: [{ limit: 10 }] },
    });
  });

  it("offers every row from an answer cut short", async () => {
    const answer = {
      ...resultOf(
        [
          column("status", "Status", "breakout", "string"),
          column("count", "Count", "aggregation", "integer"),
        ],
        [
          ["Paid", 3],
          ["Shipped", 2],
        ],
      ),
      truncated: true,
    };
    const api = shop(answer);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("radio", { name: "Table" }));
    expect((await screen.findByRole("note")).textContent).toContain("Showing the first 2 rows.");
    await user.click(await screen.findByRole("button", { name: "Download all rows" }));
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]?.body).toEqual({ format: "csv", revision: 1 });
  });

  it("says the download limit the server holds downloads to", async () => {
    const api = shop();
    api.downloadRows = 2500;
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    const answer = screen.getByRole("region", { name: "Answer" });
    await user.click(within(answer).getByRole("button", { name: "Download" }));
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Download up to 2,500 rows")).toBeDefined();
  });

  it("names the revision shown, and says so when someone changed the question since", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    api.saveAsSomeoneElse(ID, { name: "Order count, renamed" });
    const user = userEvent.setup();
    await download(user, "CSV");
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]?.body).toEqual({ format: "csv", revision: 1 });
    expect(
      await screen.findByText(
        "This question changed since you opened it. Reload it to download what it is now.",
      ),
    ).toBeDefined();
  });
});

describe("a picture of the question's chart", () => {
  useBoxes(1200, 800);

  it("is offered while the chart is drawn, saved under the question's name, and not for the table", async () => {
    const api = shop(
      resultOf(
        [
          column("status", "Status", "breakout", "string"),
          column("count", "Count", "aggregation", "integer"),
        ],
        [
          ["Paid", 3],
          ["Shipped", 2],
        ],
      ),
    );
    openQuestion(api, `/question/${ID}`);
    const answer = await screen.findByRole("region", { name: "Answer" });
    await waitFor(() => expect(answer.querySelector("[role=figure]")).not.toBeNull());
    const saved: string[] = [];
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    try {
      const user = userEvent.setup();
      await user.click(within(answer).getByRole("button", { name: "Download" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByText("Picture of the chart")).toBeDefined();
      await user.click(within(menu).getByRole("menuitem", { name: "SVG" }));
      await waitFor(() => expect(saved).toEqual(["Order count.svg"]));
      const file = vi.mocked(URL.createObjectURL).mock.calls.at(-1)?.[0];
      expect(file instanceof Blob ? file.type : undefined).toBe("image/svg+xml");
      // Nothing was asked of the server: the picture is made in the browser.
      expect(api.downloads).toEqual([]);

      // This test's browser has no canvas: the PNG is not made, and the page says so.
      await user.click(within(answer).getByRole("button", { name: "Download" }));
      await user.click(await screen.findByRole("menuitem", { name: "PNG" }));
      expect(await screen.findByText("Novi could not make the picture")).toBeDefined();
      expect(saved).toEqual(["Order count.svg"]);

      // A table is not a picture: its rows are downloaded instead.
      await user.click(screen.getByRole("radio", { name: "Table" }));
      await user.click(within(answer).getByRole("button", { name: "Download" }));
      await screen.findByRole("menuitem", { name: "CSV" });
      expect(screen.queryByRole("menuitem", { name: "SVG" })).toBeNull();
      expect(screen.queryByText("Picture of the chart")).toBeNull();
    } finally {
      clicked.mockRestore();
    }
  });
});

describe("a run on the question page", () => {
  useBoxes(1200, 800);

  it("says when it waits for other questions to finish", async () => {
    const api = shop();
    api.heartbeats = [{ type: "heartbeat", state: "waiting" }];
    api.runsGate.close();
    openQuestion(api, `/question/${ID}`);
    expect(await screen.findByText(/Waiting for other questions to finish/)).toBeDefined();
    api.runsGate.release();
    await screen.findByText("42");
  });

  it("asks past the cache on Refresh", async () => {
    const api = shop({
      ...resultOf([column("count", "Count", "aggregation", "integer")], [[42]]),
      computedAt: "2026-12-05T10:00:00.000Z",
      fromCache: true,
    });
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.runs.at(-1)?.fresh).toBe(true));
  });
});

describe("a download whose session ends before the file comes", () => {
  it("saves nothing and says nothing", async () => {
    let release: (answer: Response) => void = () => {};
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      const done = downloadRun("/api/v1/queries/download", { format: "csv" }, "orders");
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      // The person signs out; the server answers afterwards all the same.
      endRequests();
      release(new Response("id\n1\n", { headers: { "Content-Type": "text/csv" } }));
      await expect(done).resolves.toBeUndefined();
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      expect(clicked).not.toHaveBeenCalled();
    } finally {
      clicked.mockRestore();
    }
  });
});
