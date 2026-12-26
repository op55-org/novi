import { datasourceRoutes, metadataRoutes, questionRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { changedRows } from "../conflict.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { wearStyles } from "../styles.ts";
import { toastSaying } from "../toast.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A saved question's description is read and changed on its page, as its
 * title is: in place, from the revision typing began on, one save at a
 * time, and dropped by Escape.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b001";
const THEIRS_FIRST = "Someone else saved this question";
/** The question's own route, which reads it and changes it. */
const ITS_ROUTE = new RegExp(`/api/v1/questions/${ID}$`);

function shop(description: string | null) {
  const api = new FakeQuestionApi();
  api.questions.set(ID, {
    ...savedQuestion(ID, "Order count", {
      ...ordersQuery(),
      stages: [
        { aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] },
      ],
    }),
    description,
  });
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[42]]);
  return api;
}

const field = () =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Question description" });
const shown = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Question description" });

async function offered(user: UserEvent, item: string) {
  await user.click(await screen.findByRole("button", { name: "More" }));
  await screen.findByRole("menu");
  return screen.queryByRole("menuitem", { name: item });
}

describe("a question's description", () => {
  useBoxes(1200, 800);

  it("is written from the page's menu where there is none, and then reads under the title", async () => {
    const api = shop(null);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await screen.findByRole("textbox", { name: "Question name" });
    // Nothing stands in for a description that is not there.
    expect(shown()).toBeNull();

    const add = await offered(user, "Add a description");
    if (!add) throw new Error("The menu does not offer a description.");
    await user.click(add);
    const written = await field();
    await waitFor(() => expect(document.activeElement).toBe(written));
    await user.keyboard("Orders placed, refunds included.");
    await user.tab();
    await waitFor(() =>
      expect(api.updates).toEqual([
        { revision: 1, description: "Orders placed, refunds included." },
      ]),
    );
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    expect((await field()).value).toBe("Orders placed, refunds included.");
    expect(await offered(user, "Add a description")).toBeNull();
  });

  it("goes away again when nothing was written, by leaving or by Escape, and saves nothing", async () => {
    const api = shop(null);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    for (const [typed, leave] of [
      ["", "{Tab}"],
      ["Typo", "{Escape}"],
    ] as const) {
      const add = await offered(user, "Add a description");
      if (!add) throw new Error("The menu does not offer a description.");
      await user.click(add);
      const written = await field();
      await waitFor(() => expect(document.activeElement).toBe(written));
      if (typed) await user.keyboard(typed);
      await user.keyboard(leave);
      await waitFor(() => expect(shown()).toBeNull());
    }
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toEqual([]);
  });

  it("is changed in place: Enter starts a line, Enter with Ctrl saves, once", async () => {
    const api = shop("Orders placed.");
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const saving = api.wire.hold("PATCH", ITS_ROUTE);
    const text = await field();
    expect(text.value).toBe("Orders placed.");
    await user.click(text);
    await user.keyboard("{Enter}Refunds are counted.");
    expect(api.updates).toEqual([]);
    await user.keyboard("{Control>}{Enter}{Enter}{/Control}");
    await user.tab();
    await waitFor(() => expect(saving.count()).toBe(1));
    saving.end();
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    expect(api.updates).toEqual([
      { revision: 1, description: "Orders placed.\nRefunds are counted." },
    ]);
  });

  it("is taken away by emptying it", async () => {
    const api = shop("Orders placed.");
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.clear(await field());
    await user.tab();
    await waitFor(() => expect(api.questions.get(ID)?.description).toBeNull());
    expect(api.updates).toEqual([{ revision: 1, description: null }]);
    await waitFor(() => expect(shown()).toBeNull());
  });

  it("puts back what is saved on Escape, and saves nothing", async () => {
    const api = shop("Orders placed.");
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const text = await field();
    await user.clear(text);
    await user.keyboard("Typo{Escape}");
    expect(text.value).toBe("Orders placed.");
    await user.tab();
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toEqual([]);
  });

  it("asks when someone else saved since typing began, and keeps mine on top of theirs", async () => {
    const api = shop("Orders placed.");
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const text = await field();
    await user.clear(text);
    await user.keyboard("Mine");
    api.saveAsSomeoneElse(ID, { description: "Theirs" });
    await user.tab();
    const choice = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    expect(changedRows(choice)).toEqual([
      { label: "Description", yours: "Mine", theirs: "Theirs" },
    ]);
    expect(api.questions.get(ID)?.description).toBe("Theirs");
    await user.click(
      within(choice).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(api.questions.get(ID)?.description).toBe("Mine"));
    expect(api.updates.at(-1)).toEqual({ revision: 2, description: "Mine" });
  });

  it.each([
    ["took it away", null],
    ["wrote another", "Theirs"],
  ])("lives through a reading of the page in which someone else %s", async (_what, theirs) => {
    const api = shop("Orders placed.");
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const text = await field();
    await user.clear(text);
    await user.keyboard("Unfinished edit");
    api.saveAsSomeoneElse(ID, { description: theirs, name: "Orders, counted" });
    await tab.queryClient.refetchQueries({
      queryKey: apiKey(questionRoutes.get, { params: { id: ID } }),
    });
    await screen.findByDisplayValue("Orders, counted");
    // The same field, still being typed in, on the revision typing began on.
    expect(shown()).toBe(text);
    expect(document.activeElement).toBe(text);
    await user.keyboard(", now finished");
    expect(text.value).toBe("Unfinished edit, now finished");
    await user.tab();
    const choice = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    expect(api.updates).toEqual([{ revision: 1, description: "Unfinished edit, now finished" }]);
    expect(api.questions.get(ID)?.description).toBe(theirs);
    await user.click(within(choice).getByRole("button", { name: "Discard my changes" }));
    await waitFor(() => expect(shown()?.value).toBe(theirs ?? undefined));
  });

  it("lives through a reading of the page that fails, and is saved from the revision it began on", async () => {
    const api = shop("Orders placed.");
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const readAgain = () =>
      act(() =>
        tab.queryClient.refetchQueries({
          queryKey: apiKey(questionRoutes.get, { params: { id: ID } }),
        }),
      );
    const text = await field();
    await screen.findByText("42");
    await user.clear(text);
    await user.keyboard("Unfinished edit");
    api.saveAsSomeoneElse(ID, { name: "Orders, counted" });
    const recover = api.wire.failWhile("GET", ITS_ROUTE, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await readAgain();
    // What was on screen is there still, the field with its keyboard, and a line says why it may
    // be behind.
    await screen.findByText("Novi could not read this page again.");
    expect(screen.getByText("42")).toBeDefined();
    expect(shown()).toBe(text);
    expect(document.activeElement).toBe(text);
    await user.keyboard(", now finished");

    recover();
    await readAgain();
    await screen.findByDisplayValue("Orders, counted");
    await waitFor(() =>
      expect(screen.queryByText("Novi could not read this page again.")).toBeNull(),
    );
    expect(document.activeElement).toBe(text);
    expect(text.value).toBe("Unfinished edit, now finished");
    await user.tab();
    await screen.findByRole("dialog", { name: THEIRS_FIRST });
    expect(api.updates).toEqual([{ revision: 1, description: "Unfinished edit, now finished" }]);
  });

  it.each([
    ["the data sources", "GET", /\/api\/v1\/datasources$/, datasourceRoutes.list],
    ["the fields of its table", "POST", /\/tables\/fields$/, null],
  ] as const)(
    "lives through a reading of %s that fails, which Retry asks for",
    async (_what, method, path, route) => {
      const api = shop("Orders placed.");
      const tab = openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      const text = await field();
      await screen.findByText("42");
      await user.clear(text);
      await user.keyboard("Unfinished edit");
      const recover = api.wire.failWhile(method, path, () =>
        refuse(503, "unavailable", "Novi's server is restarting. Try again."),
      );
      const before = api.callsTo(method, path).length;
      await act(() =>
        tab.queryClient.refetchQueries(
          route
            ? { queryKey: apiKey(route) }
            : { predicate: ({ queryKey }) => queryKey[1] === metadataRoutes.tableFields.path },
        ),
      );
      expect(api.callsTo(method, path).length).toBeGreaterThan(before);
      await screen.findByText("Novi could not read this page again.");
      expect(shown()).toBe(text);
      expect(document.activeElement).toBe(text);
      await user.keyboard(", now finished");
      expect(screen.queryByText("Novi could not load this question's data")).toBeNull();
      expect(screen.getByText("42")).toBeDefined();

      recover();
      const failed = api.callsTo(method, path).length;
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(screen.queryByText("Novi could not read this page again.")).toBeNull(),
      );
      expect(api.callsTo(method, path).length).toBeGreaterThan(failed);
      // Leaving the field for Retry saved it, from the revision typing began on.
      await waitFor(() =>
        expect(api.updates).toEqual([
          { revision: 1, description: "Unfinished edit, now finished" },
        ]),
      );
    },
  );

  it("is read again by Retry on the line that says it could not be", async () => {
    const api = shop("Orders placed.");
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await field();
    api.saveAsSomeoneElse(ID, { description: "Orders placed, refunds included." });
    const recover = api.wire.failWhile("GET", ITS_ROUTE, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await act(() =>
      tab.queryClient.refetchQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id: ID } }),
      }),
    );
    await screen.findByText("Novi could not read this page again.");
    recover();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(shown()?.value).toBe("Orders placed, refunds included."));
    expect(screen.queryByText("Novi could not read this page again.")).toBeNull();
  });

  it.each([
    ["is no longer theirs to see", 403, "forbidden"],
    ["is gone", 404, "not-found"],
  ] as const)("closes with the page once the question %s", async (_what, status, code) => {
    const api = shop("Orders placed.");
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.clear(await field());
    await user.keyboard("Unfinished edit");
    api.wire.failWhile("GET", ITS_ROUTE, () => refuse(status, code, "Not for you."));
    await act(() =>
      tab.queryClient.refetchQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id: ID } }),
      }),
    );
    await waitFor(() => expect(shown()).toBeNull());
    expect(screen.queryByText("42")).toBeNull();
    expect(screen.queryByText("Novi could not read this page again.")).toBeNull();
    expect(api.updates).toEqual([]);
  });

  it("shows theirs when the person takes it, and sends nothing more", async () => {
    const api = shop("Orders placed.");
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.clear(await field());
    await user.keyboard("Mine");
    api.saveAsSomeoneElse(ID, { description: "Theirs" });
    await user.tab();
    const choice = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    await user.click(within(choice).getByRole("button", { name: "Discard my changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await field()).value).toBe("Theirs");
    expect(api.updates).toHaveLength(1);
  });

  it("keeps what was typed when saving fails, with Retry, and sends it again after a reload", async () => {
    const api = shop(null);
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const restarting = () => refuse(503, "unavailable", "Novi's server is restarting. Try again.");
    api.wire.interrupt("PATCH", ITS_ROUTE, restarting);
    const add = await offered(user, "Add a description");
    if (!add) throw new Error("The menu does not offer a description.");
    await user.click(add);
    const written = await field();
    await waitFor(() => expect(document.activeElement).toBe(written));
    await user.keyboard("Orders placed.");
    await user.tab();
    expect(await screen.findByText("Novi's server is restarting. Try again.")).toBeDefined();
    expect((await field()).value).toBe("Orders placed.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();

    tab.unmount();
    openQuestion(api, `/question/${ID}`, { reload: true });
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    expect(api.questions.get(ID)).toMatchObject({ description: "Orders placed.", revision: 2 });
  });

  describe("that could not be saved, once what was there is typed back", () => {
    const failedOnce = async (original: string | null) => {
      const api = shop(original);
      const tab = openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      api.wire.interrupt("PATCH", ITS_ROUTE, () =>
        refuse(503, "unavailable", "Not now. Try again."),
      );
      if (original === null) {
        const add = await offered(user, "Add a description");
        if (!add) throw new Error("The menu does not offer a description.");
        await user.click(add);
      }
      const text = await field();
      if (original === null) await waitFor(() => expect(document.activeElement).toBe(text));
      else await user.clear(text);
      await user.keyboard("Unwanted text");
      await user.tab();
      await screen.findByText("Not now. Try again.");
      return { api, tab, user, text };
    };
    /** The page is loaded again, and anything still waiting to be sent would have gone. */
    const reloaded = async (api: FakeQuestionApi) => {
      openQuestion(api, `/question/${ID}`, { reload: true });
      await screen.findByText("42");
      await new Promise((done) => setTimeout(done, 100));
    };

    it.each(["Orders placed.", null])(
      "says nothing more of it, and a reload saves nothing: %s",
      async (original) => {
        const { api, tab, user, text } = await failedOnce(original);
        await user.clear(text);
        if (original !== null) await user.keyboard(original);
        // At once, with the keyboard still in the field: there is nothing left to try again.
        expect(document.activeElement).toBe(text);
        expect(screen.queryByText("Not now. Try again.")).toBeNull();
        expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
        expect(text.getAttribute("aria-invalid")).not.toBe("true");
        await user.tab();
        expect(shown()?.value).toBe(original ?? undefined);
        tab.unmount();
        await reloaded(api);
        expect(api.updates).toEqual([]);
        expect(api.questions.get(ID)).toMatchObject({ description: original, revision: 1 });
      },
    );

    it("saves nothing by a reload before the field was left, either", async () => {
      const { api, tab, user, text } = await failedOnce("Orders placed.");
      await user.clear(text);
      await user.keyboard("Orders placed.");
      tab.unmount();
      await reloaded(api);
      expect(api.updates).toEqual([]);
      expect(api.questions.get(ID)?.description).toBe("Orders placed.");
    });

    it("is said again when something else is typed and fails", async () => {
      const { api, user, text } = await failedOnce("Orders placed.");
      await user.clear(text);
      await user.keyboard("Orders placed.");
      await user.tab();
      await waitFor(() => expect(screen.queryByText("Not now. Try again.")).toBeNull());
      api.wire.interrupt("PATCH", ITS_ROUTE, () =>
        refuse(503, "unavailable", "Still not. Try again."),
      );
      await user.type(text, " Refunds too.");
      await user.tab();
      await screen.findByText("Still not. Try again.");
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(api.updates).toEqual([{ revision: 1, description: "Orders placed. Refunds too." }]),
      );
    });
  });

  it("goes in turn with a rename, each on top of the other", async () => {
    const api = shop("Orders placed.");
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const saving = api.wire.hold("PATCH", ITS_ROUTE);
    const title = await screen.findByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.keyboard("Orders counted{Enter}");
    await user.clear(await field());
    await user.keyboard("How many orders were placed.");
    await user.tab();
    await waitFor(() => expect(saving.count()).toBe(1));
    expect(api.updates).toEqual([{ revision: 1, name: "Orders counted" }]);
    saving.end();
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toEqual({ revision: 2, description: "How many orders were placed." });
    expect(screen.queryByRole("dialog", { name: THEIRS_FIRST })).toBeNull();
  });

  it("reads as text for someone who may not change it, who is offered no way to", async () => {
    for (const description of ["Orders placed.", null]) {
      const api = shop(description);
      const stored = api.questions.get(ID);
      if (!stored) throw new Error("No question.");
      api.questions.set(ID, { ...stored, actions: { ...stored.actions, rename: false } });
      const tab = openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      expect(await offered(user, "Add a description")).toBeNull();
      expect(screen.queryByText("Orders placed.") === null).toBe(description === null);
      expect(shown()).toBeNull();
      tab.unmount();
    }
  });

  it("breaks anywhere for its reader, however long a run of letters it holds", async () => {
    const run = "A".repeat(600);
    const api = shop(run);
    const stored = api.questions.get(ID);
    if (!stored) throw new Error("No question.");
    api.questions.set(ID, { ...stored, actions: { ...stored.actions, rename: false } });
    const worn = wearStyles("ui/base.css", "features/questions/questions.css");
    try {
      openQuestion(api, `/question/${ID}`);
      const shows = getComputedStyle(await screen.findByText(run));
      expect(shows.getPropertyValue("overflow-wrap")).toBe("anywhere");
    } finally {
      worn.remove();
    }
  });

  it("is written in a column no wider than its page, however long a run it holds", async () => {
    // The field is as wide as what it holds, unless its column says otherwise.
    const worn = wearStyles("ui/base.css", "features/questions/questions.css");
    try {
      openQuestion(shop("A".repeat(600)), `/question/${ID}`);
      const titles = (await field()).closest(".question-page__titles");
      if (!titles) throw new Error("The description is not in the title's column.");
      const column = getComputedStyle(titles).getPropertyValue("grid-template-columns");
      expect(column).toBe("minmax(0, 1fr)");
    } finally {
      worn.remove();
    }
  });
});
