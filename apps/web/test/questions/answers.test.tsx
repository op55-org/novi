import type { StructuredQuery, TableMetadata } from "@novi/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tablesKey } from "../../src/api/index.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DATASOURCE, openLimit, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";
import { answerChart } from "./shop.tsx";

/**
 * An answer is tied to the question that produced it: an answer to what
 * the sentence said before is out of date and takes no clicks, and a run
 * going when what should run changes (to nothing as well) is stopped.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b101";
const STATUS = { schema: null, table: "orders", column: "status" };

/** Count of orders by status, drawn as bars. */
function shop() {
  const api = new FakeQuestionApi();
  const byStatus: StructuredQuery = {
    ...ordersQuery(),
    stages: [
      {
        breakouts: [{ name: "status", expr: { type: "column", name: "status" } }],
        aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
      },
    ],
  };
  api.questions.set(ID, {
    ...savedQuestion(ID, "Orders by status", byStatus),
    visualization: { type: "bar", settings: {} },
  });
  api.answer = (run) => {
    const measure = run.query?.stages[0]?.aggregations?.[0]?.expr;
    const average = measure?.type === "call" && measure.fn === "avg";
    return resultOf(
      [
        column("status", "Status", "breakout", "string", STATUS),
        average
          ? column("avg_total", "Average of Total", "aggregation", "decimal")
          : column("count", "Count", "aggregation", "integer"),
      ],
      average
        ? [
            ["Paid", 12.5],
            ["Shipped", 30],
          ]
        : [
            ["Paid", 40],
            ["Shipped", 25],
          ],
    );
  };
  return api;
}

/** Whether the last run the page asked for was let go of. */
function lastRunCancelled(api: FakeQuestionApi): boolean {
  const runs = api.fetch.mock.calls.filter(([input]) => /\/run$/.test(String(input)));
  return runs.at(-1)?.[1]?.signal?.aborted === true;
}

describe("an answer and the question that produced it", () => {
  useBoxes(1200, 800);

  it("takes no clicks while it answers what the sentence said before", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    await waitFor(() => expect(api.runs).toHaveLength(1));

    // The measure changes; its answer is slow to come.
    api.runsGate.close();
    await user.click(screen.getByRole("button", { name: /^Measure: Count/ }));
    const editor = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(editor).getByRole("option", { name: "Average" }));
    await user.click(within(editor).getByRole("option", { name: "Total" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));

    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();

    // The answer to the sentence as it stands arrives, and takes clicks again.
    api.runsGate.release();
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Answer" }).getAttribute("aria-busy")).toBeNull(),
    );
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(await screen.findByRole("menu")).toBeDefined();
  });

  it("says a run of the question as it stands failed, not the answer before it", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    const plain = api.answer;
    api.answer = (run) =>
      run.query
        ? { code: "unavailable", message: "The data source could not be reached." }
        : plain(run);
    await user.click(screen.getByRole("button", { name: /^Measure: Count/ }));
    const editor = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(editor).getByRole("option", { name: "Average" }));
    await user.click(within(editor).getByRole("option", { name: "Total" }));
    const answer = screen.getByRole("region", { name: "Answer" });
    expect(await within(answer).findByText("This question could not run")).toBeDefined();
    expect(within(answer).queryByRole("figure")).toBeNull();
  });

  it("stops the run going when the draft can no longer run", async () => {
    const api = shop();
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    // A change: the draft runs as a query of its own, slowly.
    api.runsGate.close();
    const editor = await openLimit(user);
    await user.click(within(editor).getByRole("button", { name: "10 rows" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(lastRunCancelled(api)).toBe(false);

    // Access changes: the person may only see Orders now, so the draft cannot run.
    api.tables = api.tables.map(
      (table): TableMetadata => ({ ...table, access: { level: "view", rowsLimited: false } }),
    );
    await app.queryClient.refetchQueries({ queryKey: tablesKey(DATASOURCE) });
    await waitFor(() => expect(lastRunCancelled(api)).toBe(true));
    api.runsGate.release();
    expect(api.runs).toHaveLength(2);
  });

  it("takes no header clicks on a table that is out of date, cut short or not", async () => {
    for (const truncated of [true, false]) {
      const api = shop();
      const answer = api.answer;
      api.answer = (run) => ({ ...answer(run), truncated });
      const tab = openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      await answerChart();
      await user.click(screen.getByRole("button", { name: "Show as table" }));
      const region = screen.getByRole("region", { name: "Answer" });
      const header = (name: string) =>
        waitFor(() => {
          const found = [...region.querySelectorAll<HTMLElement>("[role=columnheader]")].find(
            (element) => element.textContent?.startsWith(name),
          );
          if (!found) throw new Error(`No header ${name}.`);
          return found;
        });
      await header("Status");

      api.runsGate.close();
      await user.click(screen.getByRole("button", { name: /^Measure: Count/ }));
      const editor = await screen.findByRole("dialog", { name: "Measure" });
      await user.click(within(editor).getByRole("option", { name: "Average" }));
      await user.click(within(editor).getByRole("option", { name: "Total" }));
      await waitFor(() => expect(api.runs).toHaveLength(2));
      await user.click(await within(region).findByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(lastRunCancelled(api)).toBe(true));

      // The rows answer the count; the question asks for the average. A header does nothing:
      // it neither sorts the question as it stands, nor the rows of another one.
      const status = await header("Status");
      fireEvent.pointerDown(status, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerUp(status, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.click(status, { button: 0, clientX: 10, clientY: 10 });
      await new Promise((done) => setTimeout(done, 50));
      expect(api.runs).toHaveLength(2);
      expect(screen.queryByRole("button", { name: /^Sort/ })).toBeNull();
      expect((await header("Status")).getAttribute("aria-sort")).not.toBe("ascending");
      api.runsGate.release();
      tab.unmount();
    }
  });

  it("says a stopped run is stopped, not busy, and offers Run", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    api.runsGate.close();
    await user.click(screen.getByRole("button", { name: /^Measure: Count/ }));
    const editor = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(editor).getByRole("option", { name: "Average" }));
    await user.click(within(editor).getByRole("option", { name: "Total" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));

    const answer = screen.getByRole("region", { name: "Answer" });
    await user.click(await within(answer).findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(lastRunCancelled(api)).toBe(true));
    // The answer before stays, out of date and still: nothing says it is busy, and it takes no clicks.
    expect(
      within(answer).getByText("Stopped: this answer is from before your last change."),
    ).toBeDefined();
    expect(answer.querySelector("[aria-busy=true]")).toBeNull();
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();

    // Run asks for the question as it stands.
    api.runsGate.release();
    await user.click(within(answer).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.runs).toHaveLength(3));
    expect(api.runs[2]?.query?.stages[0]?.aggregations?.[0]?.expr).toMatchObject({ fn: "avg" });
    await waitFor(() =>
      expect(
        within(answer).queryByText("Stopped: this answer is from before your last change."),
      ).toBeNull(),
    );
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(await screen.findByRole("menu")).toBeDefined();
  });

  it("says how long a run took only when it took a second or more", async () => {
    const quick = shop();
    const tab = openQuestion(quick, `/question/${ID}`);
    await answerChart();
    const answer = screen.getByRole("region", { name: "Answer" });
    expect(await within(answer).findByText(/^Ran /)).toBeDefined();
    expect(within(answer).getByText(/^\d[\d,]* rows?$/)).toBeDefined();
    expect(within(answer).queryByText(/^Took /)).toBeNull();
    tab.unmount();

    const slow = shop();
    const answered = slow.answer;
    slow.answer = (run) => {
      const result = answered(run);
      return "code" in result ? result : { ...result, durationMs: 2400 };
    };
    openQuestion(slow, `/question/${ID}`);
    await answerChart();
    const again = screen.getByRole("region", { name: "Answer" });
    expect(await within(again).findByText(/^Took 2\.4/)).toBeDefined();
  });

  it("says when its data source answered, and that it came from the cache where it did", async () => {
    const answeredAt = (computedAt: string, fromCache: boolean) => {
      const api = shop();
      const answered = api.answer;
      api.answer = (run) => {
        const result = answered(run);
        return "code" in result ? result : { ...result, computedAt, fromCache };
      };
      return api;
    };
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    // Shared with another run's execution, it was not read now: it says when it was.
    const tab = openQuestion(answeredAt(minutesAgo(3), false), `/question/${ID}`);
    await answerChart();
    const answer = screen.getByRole("region", { name: "Answer" });
    expect(await within(answer).findByText("Ran 3 minutes ago")).toBeDefined();
    expect(within(answer).queryByRole("button", { name: "Refresh" })).toBeNull();
    tab.unmount();

    openQuestion(answeredAt(minutesAgo(10), true), `/question/${ID}`);
    await answerChart();
    const cached = screen.getByRole("region", { name: "Answer" });
    expect(
      await within(cached).findByText("From the cache, computed 10 minutes ago"),
    ).toBeDefined();
    expect(within(cached).getByRole("button", { name: "Refresh" })).toBeDefined();
  });

  it("says how old a copy's data is in the zone of the answer's times, and when it ran only where that could matter", async () => {
    const api = shop();
    const answered = api.answer;
    let fromCache = false;
    // The copy was taken at 23:30 UTC on 9 December: 13:30 on the 10th in Kiritimati.
    api.answer = (run) => {
      const result = answered(run);
      return "code" in result
        ? result
        : {
            ...result,
            fromCache,
            timeZone: "Pacific/Kiritimati",
            asOf: "2026-12-09T23:30:00.000Z",
          };
    };
    const tab = openQuestion(api, `/question/${ID}`);
    await answerChart();
    const answer = screen.getByRole("region", { name: "Answer" });
    // The date is said when it is not today there, and the year when it is not this year.
    expect(
      await within(answer).findByText(/^Data as of (Dec 10(, 2026)?, )?1:30\sPM$/),
    ).toBeDefined();
    // The copy would give the same now, whenever it was asked.
    expect(within(answer).queryByText(/^Ran /)).toBeNull();
    tab.unmount();

    // An answer that can move by itself, kept from before, says from when beside it.
    fromCache = true;
    openQuestion(api, `/question/${ID}`);
    await answerChart();
    const kept = screen.getByRole("region", { name: "Answer" });
    expect(await within(kept).findByText(/^From the cache, computed /)).toBeDefined();
    expect(within(kept).getByText(/^Data as of /)).toBeDefined();
  });

  it("says what rows in no particular order are where a limit cut them", async () => {
    const answeredWith = (extra: Record<string, unknown>) => {
      const api = shop();
      const answered = api.answer;
      api.answer = (run) => {
        const result = answered(run);
        return "code" in result ? result : { ...result, ...extra };
      };
      return api;
    };
    const lineOf = async () => {
      await answerChart();
      const answer = screen.getByRole("region", { name: "Answer" });
      await within(answer).findByText(/^Ran /);
      return answer;
    };
    /** What a line says the rows are: some, in no particular order; the database's first; or the first in an order. */
    const meaning = (text: string | null | undefined) =>
      /in no particular order/.test(text ?? "")
        ? "some"
        : /the database returned/.test(text ?? "")
          ? "returned"
          : /first/i.test(text ?? "")
            ? "first"
            : "none";
    /** The drawing's notice says what the line under the answer says. */
    const noticeSays = async (answer: HTMLElement, footer: string | null) => {
      const notice = (await within(answer).findByRole("note")).querySelector(".viz__notice");
      expect(meaning(notice?.textContent)).toBe(footer === null ? "first" : meaning(footer));
    };
    // Some rows of a table whose count the engine keeps: how many of about how many.
    let tab = openQuestion(
      answeredWith({ truncated: true, someRows: { of: 1_234_567_890 } }),
      `/question/${ID}`,
    );
    let answer = await lineOf();
    const counted = within(answer).getByText(/in no particular order$/);
    expect(counted.textContent).toMatch(
      /^\d[\d,]* of about 1\.2 billion rows, in no particular order$/,
    );
    expect(within(answer).queryByText(/^\d[\d,]* rows?$/)).toBeNull();
    await noticeSays(answer, counted.textContent);
    tab.unmount();
    // Where the count is not known: the rows the database gave first, never "the first" in an order.
    tab = openQuestion(
      answeredWith({ truncated: true, someRows: { of: null } }),
      `/question/${ID}`,
    );
    answer = await lineOf();
    const returned = within(answer).getByText(/^The first \d[\d,]* rows? the database returned$/);
    await noticeSays(answer, returned.textContent);
    tab.unmount();
    // Rows in an order, or every row, say nothing more than they did.
    tab = openQuestion(answeredWith({ someRows: { of: 50 } }), `/question/${ID}`);
    answer = await lineOf();
    expect(within(answer).getByText(/^\d[\d,]* rows?$/)).toBeDefined();
    expect(within(answer).queryByText(/no particular order|the database returned/)).toBeNull();
    tab.unmount();
    openQuestion(answeredWith({ truncated: true }), `/question/${ID}`);
    answer = await lineOf();
    expect(within(answer).queryByText(/no particular order|the database returned/)).toBeNull();
    await noticeSays(answer, null);
  });

  it("says nothing of the run of an answer that is out of date: rows, time taken, when", async () => {
    const api = shop();
    const answered = api.answer;
    api.answer = (run) => {
      const result = answered(run);
      return "code" in result ? result : { ...result, durationMs: 1500 };
    };
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await answerChart();
    const answer = screen.getByRole("region", { name: "Answer" });
    const runLine = () =>
      [/^\d[\d,]* rows?$/, /^Took /, /^Ran /].filter(
        (text) => within(answer).queryByText(text) !== null,
      );
    await waitFor(() => expect(runLine()).toHaveLength(3));

    // A change runs slowly: the answer drawn is to the question before it.
    api.runsGate.close();
    await user.click(screen.getByRole("button", { name: /^Measure: Count/ }));
    const editor = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(editor).getByRole("option", { name: "Average" }));
    await user.click(within(editor).getByRole("option", { name: "Total" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    await waitFor(() => expect(runLine()).toEqual([]));

    // Stopped: the stopped line and Run are what the answer says.
    await user.click(await within(answer).findByRole("button", { name: "Cancel" }));
    await within(answer).findByText("Stopped: this answer is from before your last change.");
    expect(runLine()).toEqual([]);
    expect(within(answer).getByRole("button", { name: "Run" })).toBeDefined();

    // Run, and the new answer says how its run went.
    api.runsGate.release();
    await user.click(within(answer).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(runLine()).toHaveLength(3));
  });
});

describe("an answer for another revision of the saved question", () => {
  useBoxes(1200, 800);

  it("is out of date and takes no clicks; the question is read again and run for it", async () => {
    const api = shop();
    // Someone saves the question again before its run answers: the answer is for their revision.
    api.runsGate.close();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await waitFor(() => expect(api.runs).toHaveLength(1));
    const stored = api.questions.get(ID);
    if (!stored) throw new Error("No question.");
    api.questions.set(ID, { ...stored, revision: 2, description: "Theirs" });
    api.runsGate.release();
    // The run for the revision read again is slow to come.
    api.runsGate.close();

    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(api.runs[1]).toMatchObject({ questionId: ID, query: null });
    // The answer for their revision stays drawn while the page's own comes, and takes no clicks.
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(screen.queryByRole("menu")).toBeNull();

    api.runsGate.release();
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Answer" }).getAttribute("aria-busy")).toBeNull(),
    );
    expect(document.querySelector(".question-result__stage[data-stale]")).toBeNull();
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(await screen.findByRole("menu")).toBeDefined();
  });
});
