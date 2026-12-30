import { DOWNLOAD_ID_HEADER, type StructuredQuery } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endRequests } from "../../src/api/index.ts";
import { downloadRun } from "../../src/features/runs/download.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ok, refuse } from "../wire.ts";
import { openLimit, ordersQuery } from "./fixtures.tsx";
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

type Format = "Excel" | "CSV" | "JSON lines";

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  const answer = screen.getByRole("region", { name: "Answer" });
  await user.click(within(answer).getByRole("button", { name: "Download" }));
  return screen.findByRole("menu");
}

async function download(user: ReturnType<typeof userEvent.setup>, format: Format) {
  const menu = await openMenu(user);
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
    const editor = await openLimit(user);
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
    await user.click(await screen.findByRole("button", { name: "Show as table" }));
    expect((await screen.findByRole("note")).textContent).toContain("Showing the first 2 rows.");
    await user.click(await screen.findByRole("button", { name: "Download all rows" }));
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]?.body).toEqual({ format: "xlsx", revision: 1 });
  });

  it("says every limit the server holds downloads to, unless a file holds the answer on screen", async () => {
    const statuses = (...rows: string[]) => ({
      ...resultOf(
        [column("status", "Status", "breakout", "string")],
        rows.map((row) => [row]),
      ),
      fromCache: true,
    });
    const api = shop({ ...statuses("Paid"), truncated: true });
    api.files.limit = 2;
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const said = "Download up to 2 rows, 1 GB (64 MB a row), in 30 min";
    await screen.findByText("Paid");
    expect(await within(await openMenu(user)).findByText(said)).toBeDefined();
    const now = async (...rows: string[]) => {
      await user.keyboard("{Escape}");
      api.answer = () => statuses(...rows);
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      await screen.findByText(rows[0] ?? "");
      return within(await openMenu(user)).queryByText(said);
    };
    expect(await now("Shipped", "Lost")).toBeNull();
    // Whole on screen, and a row more than a file may have.
    expect(await now("Returned", "Lost", "Paid")).not.toBeNull();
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

describe("a file a limit cut", () => {
  useBoxes(1200, 800);

  const OTHER = "0193b000-0000-7000-8000-00000000b302";
  const OUTCOMES = /^\/api\/v1\/downloads\//;
  const MORE = "“Order count.csv” has 2 rows; the answer has more.";
  const NARROW = `${MORE} Narrow it with a filter, or ask an administrator to raise the limit.`;

  /** A server that writes two rows of an answer of three. */
  function short() {
    const api = shop();
    api.files.limit = 2;
    api.files.rows = ["1", "2", "3"];
    return api;
  }

  /** Downloads the page's answer. */
  async function start(user: ReturnType<typeof userEvent.setup>, format: Format) {
    const answer = screen.getByRole("region", { name: "Answer" });
    await user.click(within(answer).getByRole("button", { name: "Download" }));
    await user.click(await screen.findByRole("menuitem", { name: format }));
  }

  /** What the answer says of files, a text for each. */
  const said = () =>
    [...screen.getByRole("region", { name: "Answer" }).querySelectorAll(".run-downloads > p")].map(
      (line) => line.textContent?.trim(),
    );
  const saved = () => vi.mocked(URL.createObjectURL).mock.calls.length;

  it("is told of under the answer once the file has ended, not before, until dismissed", async () => {
    const api = short();
    api.filesGate.close();
    const outcomes = api.wire.hold("GET", OUTCOMES);
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await start(user, "CSV");
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    // Its headings came, and its rows are on their way: nothing is saved, asked, or said.
    expect([saved(), outcomes.count(), said()]).toEqual([0, 0, []]);

    // The file is saved when it is whole, without waiting to hear how it ended.
    api.filesGate.release();
    await waitFor(() => expect(saved()).toBe(1));
    const file = vi.mocked(URL.createObjectURL).mock.calls[0]?.[0];
    expect(file instanceof Blob ? await file.text() : null).toBe("id\r\n1\r\n2");
    await waitFor(() => expect(outcomes.count()).toBe(1));
    expect(said()).toEqual([]);

    outcomes.end();
    await waitFor(() => expect(said()).toEqual([NARROW]));
    const line = screen.getByText(NARROW);
    expect(line.closest("[role=status]")).not.toBeNull();
    await user.click(
      within(line.parentElement as HTMLElement).getByRole("button", { name: "Dismiss" }),
    );
    expect(said()).toEqual([]);
  });

  it("is told of only where it was cut", async () => {
    const api = shop();
    api.files.rows = ["1", "2", "3"];
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const outcomes = api.wire.hold("GET", OUTCOMES);
    await start(userEvent.setup(), "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(1));
    outcomes.end();
    await waitFor(() => expect(api.callsTo("GET", OUTCOMES)).toHaveLength(1));
    // The answer to whether it is whole has been read by the time another file is told of.
    api.files.limit = 1;
    await start(userEvent.setup(), "JSON lines");
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0]).toContain("“Order count.jsonl” has 1 row; the answer has more.");
  });

  it("says what to do about the limit it met", async () => {
    const api = shop();
    api.files.rows = ["1", "2", "3"];
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    for (const [cut, todo] of [
      ["bytes", "Narrow it with a filter, or choose fewer columns."],
      ["value", "The next row is too large to download. Leave out its largest column."],
    ] as const) {
      api.files.endsAt = { rows: 2, cut };
      await start(user, "CSV");
      // What was said of the file before goes when another is started.
      await waitFor(() => expect(said()).toEqual([`${MORE} ${todo}`]));
    }
  });

  it("says to take CSV only where the limit it met is Excel's own", async () => {
    const api = shop();
    api.files.rows = ["1", "2", "3"];
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    for (const [cut, todo] of [
      ["format", "An Excel file cannot hold the next row. Download it as CSV."],
      ["rows", "Narrow it with a filter, or ask an administrator to raise the limit."],
      ["value", "The next row is too large to download. Leave out its largest column."],
    ] as const) {
      api.files.endsAt = { rows: 2, cut };
      await start(user, "Excel");
      await waitFor(() =>
        expect(said()).toEqual([`“Order count.xlsx” has 2 rows; the answer has more. ${todo}`]),
      );
    }
  });

  it("is not told of under another answer, whose file has the same name", async () => {
    const api = short();
    const outcomes = api.wire.hold("GET", OUTCOMES);
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await start(user, "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(1));

    // The question is changed and answered again, and that answer's file has every row.
    api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[43]]);
    const editor = await openLimit(user);
    await user.click(within(editor).getByRole("button", { name: "10 rows" }));
    await screen.findByText("43");
    api.files.limit = 1_000_000;
    await start(user, "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(2));
    outcomes.release(1);
    outcomes.release(0);
    const toast = (await screen.findByText(MORE)).closest(".ui-toast");
    expect(toast?.textContent).toMatch(/Its download started at \d{1,2}:\d{2}.*\. Narrow it/);
    expect(said()).toEqual([]);
  });

  it("is told of until its question runs again", async () => {
    const api = short();
    let count = 42;
    api.answer = () => ({
      ...resultOf([column("count", "Count", "aggregation", "integer")], [[count]]),
      computedAt: "2026-12-05T10:00:00.000Z",
      fromCache: true,
    });
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await start(user, "CSV");
    await waitFor(() => expect(said()).toEqual([NARROW]));
    count = 43;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("43");
    expect(said()).toEqual([]);
  });

  it("is told of with when it was started, where its answer was downloaded again since", async () => {
    const api = short();
    const outcomes = api.wire.hold("GET", OUTCOMES);
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await start(user, "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(1));
    api.files.limit = 1_000_000;
    await start(user, "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(2));
    // The second, which has every row, is answered first, and nothing is said of it.
    outcomes.release(1);
    outcomes.release(0);
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0]).toMatch(
      /^“Order count\.csv” has 2 rows; the answer has more\. Its download started at \d{1,2}:\d{2}/,
    );
  });

  it("is told of by its own name when it ends after another started from the same answer", async () => {
    const api = short();
    const outcomes = api.wire.hold("GET", OUTCOMES);
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    await start(user, "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(1));
    api.files.limit = 1_000_000;
    await start(user, "JSON lines");
    await waitFor(() => expect(outcomes.count()).toBe(2));
    // The second, which has every row, is answered first, and nothing is said of it.
    outcomes.release(1);
    outcomes.release(0);
    await waitFor(() => expect(said()).toHaveLength(1));
    expect(said()[0]).toContain(MORE);
  });

  it("is told of in a toast, by its name, where the page it was started from is left", async () => {
    const api = short();
    api.questions.set(OTHER, savedQuestion(OTHER, "Every order", ordersQuery()));
    api.filesGate.close();
    const { router } = openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    await start(userEvent.setup(), "CSV");
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    void router.navigate({ to: "/question/$id", params: { id: OTHER }, search: { q: undefined } });
    await waitFor(() => expect(api.runs.at(-1)?.questionId).toBe(OTHER));
    api.filesGate.release();
    const toast = await screen.findByText(MORE);
    expect(toast.closest(".ui-toast")).not.toBeNull();
    // The question now on the page says nothing of a file that is not its own.
    expect(said()).toEqual([]);
  });

  it("is not taken for whole where how it ended cannot be learned", async () => {
    const api = short();
    api.wire.failWhile("GET", OUTCOMES, () =>
      refuse(404, "not-found", "There is no such download of yours, or it has not ended."),
    );
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    await start(userEvent.setup(), "CSV");
    await waitFor(() =>
      expect(said()).toEqual([
        "Novi could not check whether “Order count.csv” has every row. Download it again to find out.",
      ]),
    );
  });

  it("is incomplete where it broke: nothing is saved, and why is said by what the server says", async () => {
    const api = shop();
    api.files.rows = ["1", "2", "3"];
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    const user = userEvent.setup();
    const broken = "“Order count.csv” is incomplete and was not saved.";
    for (const [code, why] of [
      [
        "query-timeout",
        "Its download reached the time limit after 2 rows. Narrow it with a filter, or ask an administrator to raise the limit.",
      ],
      ["query-cancelled", "Its download was stopped after 2 rows. Download it again."],
      [
        "datasource-unavailable",
        "Its data source stopped answering after 2 rows. Download it again. If that fails too, ask an administrator to check the data source.",
      ],
      [
        "query-failed",
        "Its data source stopped with an error after 2 rows. Download it again, or narrow it with a filter.",
      ],
      [
        "internal",
        "Its download failed after 2 rows. Download it again. If that fails too, tell an administrator.",
      ],
      // A server that was killed says nothing of it: all that is known is that the answer stopped.
      [null, "The connection to Novi closed before its end. Download it again."],
    ] as const) {
      api.files.breaksAt = { rows: 2, code };
      await start(user, "CSV");
      await waitFor(() => expect(said()).toEqual([`${broken} ${why}`]));
    }
    expect(saved()).toBe(0);
    // The server was reached each time: the page never says otherwise.
    expect(screen.queryByText(/could not be reached/)).toBeNull();
    expect(document.querySelector(".ui-toast")).toBeNull();
  });

  it("is incomplete where the server says so, though it reached the page as a whole one", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    // Something between the two ended the broken answer as a finished one.
    api.wire.interrupt("GET", OUTCOMES, () =>
      ok({ state: "failed", rows: 2, code: "query-timeout" }),
    );
    await start(userEvent.setup(), "CSV");
    await waitFor(() =>
      expect(said()).toEqual([
        "“Order count.csv” is incomplete. Its download reached the time limit after 2 rows. Narrow it with a filter, or ask an administrator to raise the limit.",
      ]),
    );
    expect(saved()).toBe(1);
  });

  it("is told of in a toast where it broke after its page was left", async () => {
    const api = shop();
    api.questions.set(OTHER, savedQuestion(OTHER, "Every order", ordersQuery()));
    api.files.breaksAt = { rows: 1, code: "query-timeout" };
    api.filesGate.close();
    const { router } = openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    await start(userEvent.setup(), "CSV");
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    void router.navigate({ to: "/question/$id", params: { id: OTHER }, search: { q: undefined } });
    await waitFor(() => expect(api.runs.at(-1)?.questionId).toBe(OTHER));
    api.filesGate.release();
    const toast = await screen.findByText(
      "“Order count.csv” is incomplete and was not saved. Its download reached the time limit after 1 row.",
    );
    expect(toast.closest(".ui-toast")).not.toBeNull();
    expect(saved()).toBe(0);
  });

  it("is told to nobody once the session it was downloaded in has ended", async () => {
    const api = short();
    const outcomes = api.wire.hold("GET", OUTCOMES);
    openQuestion(api, `/question/${ID}`);
    await screen.findByText("42");
    await start(userEvent.setup(), "CSV");
    await waitFor(() => expect(outcomes.count()).toBe(1));
    endRequests();
    outcomes.end();
    await waitFor(() => expect(outcomes.count()).toBe(0));
    expect(said()).toEqual([]);
    expect(screen.queryByText(/Order count\.csv/)).toBeNull();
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
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((item) => item.textContent),
      ).toEqual(["Excel", "CSV", "PNG", "SVG", "JSON lines"]);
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
      await user.click(screen.getByRole("button", { name: "Show as table" }));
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

describe("asking how a download ended", () => {
  const DOWNLOAD = "0193b000-0000-7000-8000-00000000d002";
  const file = () =>
    new Response("id\r\n1", {
      headers: { "Content-Type": "text/csv", [DOWNLOAD_ID_HEADER]: DOWNLOAD },
    });
  const answered = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  /** The server restarting: its listener is gone, then it is up and not ready. */
  const restarting = [
    () => Promise.reject(new TypeError("Failed to fetch")),
    () =>
      Promise.resolve(
        answered(503, { error: { code: "unavailable", message: "Novi is starting." } }),
      ),
  ];

  /** Downloads against `outcomes`, one for each asking, the last for all that follow. */
  function asking(outcomes: (() => Promise<Response>)[]) {
    let asked = 0;
    const fetch = vi.fn((input: RequestInfo | URL) =>
      String(input).endsWith("/download")
        ? Promise.resolve(file())
        : (outcomes[Math.min(asked++, outcomes.length - 1)]?.() ?? Promise.reject(new Error())),
    );
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.useFakeTimers();
    return {
      asked: () => asked,
      done: downloadRun("/api/v1/queries/download", { format: "csv" }, "orders"),
    };
  }
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is done again while the server restarts, until it says", async () => {
    const outcome = { state: "cut", rows: 1, cut: "rows" };
    const { done, asked } = asking([...restarting, () => Promise.resolve(answered(200, outcome))]);
    await vi.runAllTimersAsync();
    expect(await done).toEqual({ file: "orders.csv", saved: true, outcome });
    expect(asked()).toBe(3);
  });

  it("is given up after five times", async () => {
    const { done, asked } = asking(restarting.slice(0, 1));
    await vi.runAllTimersAsync();
    expect(await done).toEqual({ file: "orders.csv", saved: true, outcome: null });
    expect(asked()).toBe(5);
  });

  it("is not done again in another session than the download's", async () => {
    const { done, asked } = asking(restarting.slice(0, 1));
    await vi.waitFor(() => expect(asked()).toBe(1));
    endRequests();
    await vi.runAllTimersAsync();
    expect(await done).toBeUndefined();
    expect(asked()).toBe(1);
  });
});
