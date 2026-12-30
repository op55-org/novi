import type { NativeQuery, Parameter, ParameterValue, ParameterValues } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseExactJson } from "../src/app/search.ts";
import { LONGEST_ADDRESS } from "../src/features/collections/SharedLink.tsx";
import { readValues } from "../src/features/dashboards/filters.ts";
import { onScreen } from "../src/features/dashboards/on-screen.ts";
import {
  columnTarget,
  DASHBOARD_ID,
  dashboard,
  parameter,
  questionCard,
} from "./dashboards/fixtures.ts";
import {
  column,
  FakeDashboardApi,
  openDashboard,
  QUESTIONS,
  resultOf,
  shownOf,
} from "./dashboards/harness.tsx";
import { DATASOURCE } from "./questions/fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./questions/harness.tsx";
import { useBoxes } from "./visualization/harness.tsx";

/**
 * The link in Share opens what the person sees: the filters or the values
 * chosen and the tab, exactly, and nothing else of the page's own.
 */

afterEach(() => vi.unstubAllGlobals());

const status = parameter("Status", "text", { multiple: true, default: ["Paid"] });
const total = parameter("Total", "number", { operator: "greater-than" });
const FIRST = "0193b000-0000-7000-8000-0000000000a1";
const SECOND = "0193b000-0000-7000-8000-0000000000a2";

/** The values an address gives when it is opened, read as the router reads it. */
const opened = (parameters: Parameter[], url: string) =>
  readValues(
    parameters,
    Object.fromEntries(
      [...new URL(url).searchParams].map(([key, text]) => {
        try {
          return [key, parseExactJson(text)];
        } catch {
          return [key, text];
        }
      }),
    ),
  );

const linkField = (dialog: HTMLElement) =>
  within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Link" });

async function openShare(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Share" }));
  return screen.findByRole("dialog", { name: /^Share/ });
}

describe("what a page shows other than its defaults, in words", () => {
  const cases: [string, Parameter, ParameterValue, string | null][] = [
    ["a value", parameter("Status", "text"), "Completed", "Status is Completed"],
    ["several", status, ["Sent", "Held"], "Status is Sent and 1 more"],
    ["its default", status, ["Paid"], null],
    ["one cleared", status, null, "Status is cleared"],
    ["a comparison", total, 5, "Total is more than 5"],
    [
      "part of a text",
      parameter("Name", "text", { operator: "contains" }),
      "Ada",
      "Name contains Ada",
    ],
    [
      "a period",
      parameter("Created at", "date-range"),
      { type: "relative", direction: "last", amount: 30, unit: "day", includeCurrent: false },
      "Created at: Previous 30 days",
    ],
    ["one the filter cannot take", total, "many", null],
  ];
  it.each(cases)("says %s", (_what, filter, value, words) => {
    expect(onScreen([filter], { [filter.id]: value }, "UTC")?.words ?? null).toBe(words);
  });
});

describe("the link to a dashboard", () => {
  useBoxes(1200, 800);

  function shop(parameters: Parameter[]) {
    const api = new FakeDashboardApi();
    api.board = dashboard({
      parameters,
      tabs: [
        { id: FIRST, name: "Sales" },
        { id: SECOND, name: "Notes" },
      ],
      cards: [FIRST, SECOND].map((tabId) =>
        questionCard(
          shownOf(QUESTIONS.byStatus.question),
          { x: 0, y: 0, w: 8, h: 4, tabId },
          {
            questionId: QUESTIONS.byStatus.question.id,
            wiring: parameters.map((each) => ({
              parameterId: each.id,
              target: columnTarget(each.name.toLowerCase()),
            })),
          },
        ),
      ),
    });
    return api;
  }

  it("keeps the filters and the tab, says which, and leaves out what is the person's own", async () => {
    const api = shop([status, total]);
    const values = { [status.id]: null, [total.id]: "9007199254740993" };
    openDashboard(
      api,
      `/dashboard/${DASHBOARD_ID}?status=&~tab=${SECOND}&~refresh=5&~values=${encodeURIComponent(JSON.stringify({ [total.id]: 3 }))}&total=9007199254740993`,
    );
    const user = userEvent.setup();
    const dialog = await openShare(user);
    const keep = await within(dialog).findByRole("checkbox", { name: /^Keep the filters/ });
    expect(keep).toHaveProperty("checked", true);
    expect(
      within(dialog).getByText(
        "Status is cleared · Total is more than 9007199254740993 · Tab: Notes",
      ),
    ).toBeTruthy();

    const whole = linkField(dialog).value;
    expect([...new URL(whole).searchParams.keys()].sort()).toEqual(["status", "total", "~tab"]);
    expect(new URL(whole).searchParams.get("~tab")).toBe(SECOND);
    expect(opened([status, total], whole)).toEqual(values);
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    await within(dialog).findByRole("button", { name: "Copied" });
    expect(await navigator.clipboard.readText()).toBe(whole);

    // The bare address: what was copied is said of the other link alone.
    await user.click(keep);
    const bare = `${window.location.origin}/dashboard/${DASHBOARD_ID}`;
    expect(linkField(dialog).value).toBe(bare);
    expect(within(dialog).queryByRole("button", { name: "Copied" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(await navigator.clipboard.readText()).toBe(bare);
  });

  it("says nothing of a copy that ends after another was pressed", async () => {
    openDashboard(shop([status]), `/dashboard/${DASHBOARD_ID}?status=Sent`);
    const user = userEvent.setup();
    const dialog = await openShare(user);
    const keep = await within(dialog).findByRole("checkbox", { name: /^Keep the filters/ });
    let end = () => {};
    const written = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            end = () => resolve();
          }),
      )
      .mockRejectedValueOnce(new Error("Not allowed."));
    const copy = () => user.click(within(dialog).getByRole("button", { name: "Copy" }));
    await copy();
    await user.click(keep);
    await copy();
    const refused = "Novi could not copy the link. Select it and copy it.";
    await within(dialog).findByText(refused);
    expect(written).toHaveBeenCalledTimes(2);
    // The clipboard holds the filters now, and the link shown is the one without them.
    await act(async () => end());
    expect(within(dialog).queryByRole("button", { name: "Copied" })).toBeNull();
    expect(within(dialog).getByText(refused)).toBeTruthy();
  });

  it("offers nothing to keep where nothing was chosen, and only the tab where that is all", async () => {
    const api = shop([status]);
    const { router } = openDashboard(
      api,
      `/dashboard/${DASHBOARD_ID}?status=${encodeURIComponent('["Paid"]')}&~refresh=5`,
    );
    const user = userEvent.setup();
    let dialog = await openShare(user);
    expect(await within(dialog).findByRole("textbox", { name: "Link" })).toHaveProperty(
      "value",
      `${window.location.origin}/dashboard/${DASHBOARD_ID}`,
    );
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await act(() =>
      router.navigate({
        to: "/dashboard/$id",
        params: { id: DASHBOARD_ID },
        search: { "~tab": SECOND },
      }),
    );
    dialog = await openShare(user);
    expect(await within(dialog).findByRole("checkbox", { name: /^Keep the tab/ })).toBeTruthy();
    expect([...new URL(linkField(dialog).value).searchParams]).toEqual([["~tab", SECOND]]);
  });

  it("says that values too long for an address are left out, and cuts none", async () => {
    const api = shop([status]);
    const long = "x".repeat(LONGEST_ADDRESS);
    openDashboard(
      api,
      `/dashboard/${DASHBOARD_ID}?status=${encodeURIComponent(JSON.stringify([long]))}`,
    );
    const dialog = await openShare(userEvent.setup());
    expect(
      await within(dialog).findByText(
        "The filters are too long for a link. This one opens without them.",
      ),
    ).toBeTruthy();
    expect(linkField(dialog).value).toBe(`${window.location.origin}/dashboard/${DASHBOARD_ID}`);
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
  });
});

describe("the link to a SQL question", () => {
  useBoxes(1200, 800);
  const ID = "0193b000-0000-7000-8000-00000000d0f1";
  const bySQL: NativeQuery = {
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: DATASOURCE,
    text: "SELECT 1 WHERE status = {{status}} AND name = {{q}} [[AND total > {{Status}}]]",
    tags: [
      { name: "status", kind: "value", type: "text", default: "paid" },
      { name: "q", kind: "value", type: "text", default: "a" },
      { name: "Status", kind: "value", type: "number", default: 1 },
    ],
  };
  function shop() {
    const api = new FakeQuestionApi();
    api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
    api.questions.set(ID, savedQuestion(ID, "Large orders", bySQL));
    return api;
  }
  const lastValues = (api: FakeQuestionApi): ParameterValues | undefined =>
    api.runs.at(-1)?.parameters;

  /** Gives the variable whose control is called `name` a value, and only that one. */
  const give = async (user: ReturnType<typeof userEvent.setup>, name: RegExp, value: string) => {
    const filters = await screen.findByRole("group", { name: "Filters" });
    await user.click(within(filters).getByRole("button", { name }));
    const editor = within(await screen.findByRole("dialog"));
    const input = editor.queryByRole("combobox") ?? editor.getByRole("textbox");
    await user.clear(input);
    await user.type(input, `${value}{Enter}`);
    const apply = editor.queryByRole("button", { name: "Apply" });
    if (apply) await user.click(apply);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };

  it("keeps the values of its variables, and opens on them", async () => {
    const api = shop();
    const { unmount } = openQuestion(api, `/question/${ID}?status=held`);
    await waitFor(() => expect(lastValues(api)).toEqual({ status: "held" }));
    const user = userEvent.setup();
    // Two whose names differ by a capital alone, one called as the page's own key, one cleared.
    await give(user, /^Q/, "b");
    await waitFor(() => expect(lastValues(api)).toEqual({ status: "held", q: "b" }));

    const dialog = await openShare(user);
    await within(dialog).findByText(/Status is held · Q is b/);
    const link = linkField(dialog).value;
    unmount();

    const again = shop();
    const next = new URL(link);
    openQuestion(again, `${next.pathname}${next.search}&Status=7`);
    await waitFor(() => expect(lastValues(again)).toEqual({ status: "held", q: "b", Status: 7 }));
  });

  it("keeps the address it was opened with saying what is on screen, and no other", async () => {
    const api = shop();
    const { router } = openQuestion(api, `/question/${ID}?status=held&Status=7`);
    const user = userEvent.setup();
    const search = () => router.state.location.searchStr;
    const reset = () => user.click(screen.getByRole("button", { name: "Reset filters" }));
    const entries = router.history.length;
    await give(user, /^Q/, "b");
    await waitFor(() => expect(search()).toBe("?status=held&%7Eq=b&Status=7"));
    await give(user, /^Status 7/, "1");
    await waitFor(() => expect(search()).toBe("?status=held&%7Eq=b"));
    await reset();
    await waitFor(() => expect(search()).toBe(""));
    expect(router.history.length).toBe(entries);
    await waitFor(() => expect(lastValues(api)).toEqual({}));
  });

  it("leaves the address of a question opened by itself alone", async () => {
    const api = shop();
    const { router } = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await give(user, /^Q/, "b");
    await waitFor(() => expect(lastValues(api)).toEqual({ q: "b" }));
    expect(router.state.location.searchStr).toBe("");
  });

  it("leaves out a value its variable cannot take, as a dashboard does", async () => {
    const api = shop();
    openQuestion(api, `/question/${ID}?Status=many&status=held`);
    await waitFor(() => expect(lastValues(api)).toEqual({ status: "held" }));
  });
});
