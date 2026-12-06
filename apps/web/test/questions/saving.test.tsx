import { questionRoutes, type StructuredQuery } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { draftOf } from "../../src/features/questions/draft.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion, withDraft } from "./harness.tsx";

/**
 * Saving a question someone else saved since it was opened: the draft
 * keeps the revision it was started from, whatever the page reads in the
 * background, so Save meets the server's conflict instead of putting the
 * person's draft over the other person's work.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b001";

/** Count of rows from Orders, saved at revision 1. */
function shop() {
  const api = new FakeQuestionApi();
  const counted: StructuredQuery = {
    ...ordersQuery(),
    stages: [{ aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] }],
  };
  api.questions.set(ID, savedQuestion(ID, "Order count", counted));
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[42]]);
  return { api, counted };
}

const theirQuery = (counted: StructuredQuery): StructuredQuery => ({
  ...counted,
  stages: [{ ...counted.stages[0], limit: 5 }],
});

/** Reads the question again in the background, as a refetch on focus does. */
async function reload(app: ReturnType<typeof openQuestion>, api: FakeQuestionApi) {
  const before = api.callsTo("GET", new RegExp(`/api/v1/questions/${ID}$`)).length;
  await app.queryClient.refetchQueries({
    queryKey: apiKey(questionRoutes.get, { params: { id: ID } }),
  });
  expect(api.callsTo("GET", new RegExp(`/api/v1/questions/${ID}$`)).length).toBe(before + 1);
}

async function addLimit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Limit the rows" }));
  const editor = await screen.findByRole("dialog", { name: "Row limit" });
  await user.click(within(editor).getByRole("button", { name: "First 10 rows" }));
  await screen.findByRole("button", { name: "Save changes" });
}

describe("a question someone else saved since it was opened", () => {
  useBoxes(1200, 800);

  it("keeps my draft on screen after a background reload, and Save meets the conflict", async () => {
    const { api, counted } = shop();
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);

    api.saveAsSomeoneElse(ID, { name: "Order count (theirs)", query: theirQuery(counted) });
    await reload(app, api);
    // Nothing on screen changed: my limit is still the draft's.
    expect(screen.getByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toMatchObject({ revision: 1 });
    expect(
      await screen.findByText(/Someone saved this question after you opened it/),
    ).toBeDefined();
    // Their work stands.
    expect(api.questions.get(ID)?.query).toEqual(theirQuery(counted));
  });

  it("takes the newer version when nothing is unsaved", async () => {
    const { api, counted } = shop();
    const app = openQuestion(api, `/question/${ID}`);
    await screen.findByRole("button", { name: "Limit the rows" });
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    await reload(app, api);
    expect(await screen.findByRole("button", { name: /^Row limit: .*5/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("keeps the revision a draft in the address was started from, across a reload of the page", async () => {
    const { api, counted } = shop();
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    const mine = { ...counted, stages: [{ ...counted.stages[0], limit: 10 }] };
    openQuestion(api, withDraft(`/question/${ID}`, { ...draftOf(mine), revision: 1 }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toMatchObject({ revision: 1 });
    expect(
      await screen.findByText(/Someone saved this question after you opened it/),
    ).toBeDefined();
  });

  it("keeps the revision a draft was started from through back, someone else's save, a reload, and forward", async () => {
    const { api, counted } = shop();
    // At revision 2.
    api.saveAsSomeoneElse(ID, { name: "Order count, revised" });
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const q = () => (app.router.state.location.search as { q?: string }).q;
    await waitFor(() => expect(q()).toBeDefined());
    const draft = q();

    app.router.history.back();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
    // Someone saves a limit of 5: revision 3.
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    // The page is reloaded, and the person goes forward to their draft.
    app.unmount();
    const again = openQuestion(api, ["/", `/question/${ID}`, `/question/${ID}?q=${draft}`], {
      reload: true,
      index: 1,
    });
    await screen.findByRole("button", { name: /^Row limit: .*5/ });
    again.router.history.forward();
    await screen.findByRole("button", { name: /^Row limit: .*10/ });
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toMatchObject({ revision: 2 });
    expect(
      await screen.findByText(/Someone saved this question after you opened it/),
    ).toBeDefined();
    expect(api.questions.get(ID)?.query).toEqual(theirQuery(counted));
  });

  it("moves the draft onto my own rename, so my next save does not meet a conflict", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const title = screen.getByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.type(title, "Ten orders{Enter}");
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toEqual({ revision: 1, name: "Ten orders" });
    await screen.findByText("Renamed");

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toMatchObject({ revision: 2 });
    expect(await screen.findByText("Saved")).toBeDefined();
    expect(api.questions.get(ID)).toMatchObject({ name: "Ten orders", revision: 3 });
  });
});

describe("renaming a question in place, by the keyboard", () => {
  useBoxes(1200, 800);

  it("drops the typed name on Escape and saves nothing", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    await user.click(title);
    await user.clear(title);
    await user.keyboard("Typo{Escape}");
    expect(title.value).toBe("Order count");
    await user.tab();
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toEqual([]);
  });

  it("saves on Enter once, and on leaving", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    await user.click(title);
    await user.clear(title);
    await user.keyboard("Orders counted{Enter}");
    await waitFor(() => expect(api.updates).toHaveLength(1));
    await screen.findByText("Renamed");
    await user.tab();
    expect(api.updates).toEqual([{ revision: 1, name: "Orders counted" }]);

    await user.click(title);
    await user.keyboard(", weekly");
    await user.tab();
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toEqual({ revision: 2, name: "Orders counted, weekly" });
  });

  it("sends one rename however often Enter is pressed, or the field left, while it is on its way", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    const renamed = api.wire.hold("PATCH", new RegExp(`/api/v1/questions/${ID}$`));
    await user.click(title);
    await user.clear(title);
    await user.keyboard("Renamed once{Enter}{Enter}");
    await user.tab();
    await waitFor(() => expect(renamed.count()).toBe(1));
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toEqual([{ revision: 1, name: "Renamed once" }]);
    renamed.end();
    expect(await screen.findByText("Renamed")).toBeDefined();
    expect(screen.queryByText(/Someone/)).toBeNull();
  });

  it("keeps what was typed when a rename fails, says why under it, and tries again from there", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    api.wire.interrupt("PATCH", new RegExp(`/api/v1/questions/${ID}$`), () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await user.click(title);
    await user.clear(title);
    await user.keyboard("Weekly orders{Enter}");
    expect(await screen.findByText("Novi's server is restarting. Try again.")).toBeDefined();
    expect(title.value).toBe("Weekly orders");
    expect(title.getAttribute("aria-invalid")).toBe("true");

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Renamed")).toBeDefined();
    expect(api.questions.get(ID)?.name).toBe("Weekly orders");
    expect(screen.queryByText("Novi's server is restarting. Try again.")).toBeNull();
  });
});
