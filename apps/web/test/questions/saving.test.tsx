import { questionRoutes, type StructuredQuery } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { draftOf } from "../../src/features/questions/draft.ts";
import { pickCollection } from "../pick.ts";
import { toastSaying } from "../toast.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { ordersQuery } from "./fixtures.tsx";
import { type FakeQuestionApi, OTHER_COLLECTION_ID, openQuestion, withDraft } from "./harness.tsx";
import { countedShop, limitTo } from "./shop.tsx";

/**
 * Saving a question someone else saved since it was opened: the draft
 * keeps the revision it was started from, whatever the page reads in the
 * background, so Save meets the server's conflict instead of putting the
 * person's draft over the other person's work, and the page asks whose
 * changes stay (`choosing.test.tsx`).
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b001";
/** The choice the page asks when someone else saved first. */
const THEIRS_FIRST = "Someone else saved this question";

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
  await limitTo(user, 10);
  await screen.findByRole("button", { name: "Save changes" });
}

describe("a question someone else saved since it was opened", () => {
  useBoxes(1200, 800);

  it("keeps my draft on screen after a background reload, and Save meets the conflict", async () => {
    const { api, counted } = countedShop(ID);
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
    expect(await screen.findByRole("dialog", { name: THEIRS_FIRST })).toBeDefined();
    // Their work stands.
    expect(api.questions.get(ID)?.query).toEqual(theirQuery(counted));
  });

  it("takes the newer version when nothing is unsaved", async () => {
    const { api, counted } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    await screen.findByRole("button", { name: "Add to the question" });
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    await reload(app, api);
    expect(await screen.findByRole("button", { name: /^Row limit: .*5/ })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("keeps the revision a draft in the address was started from, across a reload of the page", async () => {
    const { api, counted } = countedShop(ID);
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    const mine = { ...counted, stages: [{ ...counted.stages[0], limit: 10 }] };
    openQuestion(api, withDraft(`/question/${ID}`, { ...draftOf(mine), revision: 1 }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toMatchObject({ revision: 1 });
    expect(await screen.findByRole("dialog", { name: THEIRS_FIRST })).toBeDefined();
  });

  it("keeps the revision a draft was started from through back, someone else's save, a reload, and forward", async () => {
    const { api, counted } = countedShop(ID);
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
    expect(await screen.findByRole("dialog", { name: THEIRS_FIRST })).toBeDefined();
    expect(api.questions.get(ID)?.query).toEqual(theirQuery(counted));
  });

  it("keeps what I saved when a read begun before it answers after it", async () => {
    const { api } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    const queryKey = apiKey(questionRoutes.get, { params: { id: ID } });
    const late = api.wire.hold("GET", new RegExp(`/api/v1/questions/${ID}$`));
    void app.queryClient.refetchQueries({ queryKey });
    await waitFor(() => expect(late.count()).toBe(1));

    await user.click(title);
    await user.clear(title);
    await user.keyboard("Renamed once{Enter}");
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    late.end();
    await waitFor(() => expect(app.queryClient.isFetching({ queryKey })).toBe(0));
    expect(app.queryClient.getQueryData(queryKey)).toMatchObject({
      name: "Renamed once",
      revision: 2,
    });
    expect(title.value).toBe("Renamed once");
  });

  it("moves the draft onto my own rename, so my next save does not meet a conflict", async () => {
    const { api } = countedShop(ID);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const title = screen.getByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.type(title, "Ten orders{Enter}");
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toEqual({ revision: 1, name: "Ten orders" });
    await screen.findByText(toastSaying("Renamed"));

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toMatchObject({ revision: 2 });
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    expect(api.questions.get(ID)).toMatchObject({ name: "Ten orders", revision: 3 });
  });
});

describe("renaming a question in place, by the keyboard", () => {
  useBoxes(1200, 800);

  it("drops the typed name on Escape and saves nothing", async () => {
    const { api } = countedShop(ID);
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
    const { api } = countedShop(ID);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    await user.click(title);
    await user.clear(title);
    await user.keyboard("Orders counted{Enter}");
    await waitFor(() => expect(api.updates).toHaveLength(1));
    await screen.findByText(toastSaying("Renamed"));
    await user.tab();
    expect(api.updates).toEqual([{ revision: 1, name: "Orders counted" }]);

    await user.click(title);
    await user.keyboard(", weekly");
    await user.tab();
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toEqual({ revision: 2, name: "Orders counted, weekly" });
  });

  it("sends one rename however often Enter is pressed, or the field left, while it is on its way", async () => {
    const { api } = countedShop(ID);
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
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    expect(screen.queryByText(/Someone/)).toBeNull();
  });

  it("keeps what was typed when a rename fails, says why under it, and tries again from there", async () => {
    const { api } = countedShop(ID);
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
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    expect(api.questions.get(ID)?.name).toBe("Weekly orders");
    expect(screen.queryByText("Novi's server is restarting. Try again.")).toBeNull();
  });
});

describe("a name typed in place while someone else saves", () => {
  useBoxes(1200, 800);

  const typeName = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    await user.click(title);
    await user.clear(title);
    await user.keyboard(text);
    return title;
  };

  it("is sent from the revision typing began on, whatever is read in the background, and asks", async () => {
    const { api } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = await typeName(user, "Mine");
    api.saveAsSomeoneElse(ID, { name: "Theirs" });
    await reload(app, api);
    expect(title.value).toBe("Mine");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toEqual({ revision: 1, name: "Mine" });
    const choice = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    expect(api.questions.get(ID)?.name).toBe("Theirs");
    await user.click(
      within(choice).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(api.questions.get(ID)?.name).toBe("Mine"));
    expect(api.updates.at(-1)).toEqual({ revision: 2, name: "Mine" });
  });

  it("is sent from a newer revision read before typing began", async () => {
    const { api } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await screen.findByRole("textbox", { name: "Question name" });
    api.saveAsSomeoneElse(ID, { name: "Theirs" });
    await reload(app, api);
    await waitFor(() =>
      expect(
        (screen.getByRole("textbox", { name: "Question name" }) as HTMLInputElement).value,
      ).toBe("Theirs"),
    );
    await typeName(user, "Mine{Enter}");
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    expect(api.updates).toEqual([{ revision: 2, name: "Mine" }]);
  });

  it("waits for the person's choice through a reload, and asks it again", async () => {
    const { api } = countedShop(ID);
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await typeName(user, "Mine");
    api.saveAsSomeoneElse(ID, { name: "Theirs" });
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: THEIRS_FIRST });

    tab.unmount();
    const reloaded = openQuestion(api, `/question/${ID}`, { reload: true });
    const again = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    expect(
      (screen.getByRole("textbox", { name: "Question name", hidden: true }) as HTMLInputElement)
        .value,
    ).toBe("Mine");
    // Sent again from the revision it was typed on: the server refuses it as before.
    expect(api.updates).toEqual([
      { revision: 1, name: "Mine" },
      { revision: 1, name: "Mine" },
    ]);
    await user.click(
      within(again).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(api.questions.get(ID)?.name).toBe("Mine"));
    expect(api.updates.at(-1)).toEqual({ revision: 2, name: "Mine" });

    // Saved: a reload has nothing more to send.
    await screen.findByText(toastSaying("Renamed"));
    const sent = api.updates.length;
    reloaded.unmount();
    openQuestion(api, `/question/${ID}`, { reload: true });
    await screen.findByRole("textbox", { name: "Question name" });
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toHaveLength(sent);
  });

  it("taking theirs through a reload forgets mine", async () => {
    const { api } = countedShop(ID);
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await typeName(user, "Mine");
    api.saveAsSomeoneElse(ID, { name: "Theirs" });
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: THEIRS_FIRST });
    tab.unmount();
    openQuestion(api, `/question/${ID}`, { reload: true });
    const again = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    await user.click(within(again).getByRole("button", { name: "Discard my changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: THEIRS_FIRST })).toBeNull());
    expect((screen.getByRole("textbox", { name: "Question name" }) as HTMLInputElement).value).toBe(
      "Theirs",
    );
    expect(api.questions.get(ID)?.name).toBe("Theirs");
  });

  it("sends a rename that failed again after a reload, from where it was typed", async () => {
    const { api } = countedShop(ID);
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    api.wire.interrupt("PATCH", new RegExp(`/api/v1/questions/${ID}$`), () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await typeName(user, "Weekly orders{Enter}");
    await screen.findByText("Novi's server is restarting. Try again.");
    tab.unmount();
    openQuestion(api, `/question/${ID}`, { reload: true });
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    expect(api.questions.get(ID)).toMatchObject({ name: "Weekly orders", revision: 2 });
  });

  it("ends a name still being typed with a reload, as Escape does", async () => {
    const { api } = countedShop(ID);
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await typeName(user, "Half typed");
    tab.unmount();
    openQuestion(api, `/question/${ID}`, { reload: true });
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    expect(title.value).toBe("Order count");
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toEqual([]);
  });
});

describe("a save of the draft waiting for the person's choice", () => {
  useBoxes(1200, 800);

  it("is asked again after a reload, and the choice made then is done", async () => {
    const { api, counted } = countedShop(ID);
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    api.saveAsSomeoneElse(ID, { name: "Theirs", query: theirQuery(counted) });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByRole("dialog", { name: THEIRS_FIRST });

    const address = tab.app.location().href;
    tab.unmount();
    openQuestion(api, address, { reload: true });
    const again = await screen.findByRole("dialog", { name: THEIRS_FIRST });
    // Asked without sending anything again.
    expect(api.updates).toHaveLength(1);
    await user.click(
      within(again).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.questions.get(ID)?.revision).toBe(3));
    expect(api.updates.at(-1)).toMatchObject({ revision: 2 });
    expect(api.questions.get(ID)?.name).toBe("Theirs");
  });
});

describe("a rename and Save changes of one question", () => {
  useBoxes(1200, 800);

  const updates = new RegExp(`/api/v1/questions/${ID}$`);

  it("go in turn: the save waits for the rename and goes on top of it", async () => {
    const { api, counted } = countedShop(ID);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const held = api.wire.hold("PATCH", updates);
    const title = screen.getByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.type(title, "Ten orders");
    // Leaving the name sends the rename; the click asks for the save.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toEqual([{ revision: 1, name: "Ten orders" }]);

    held.release();
    await waitFor(() => expect(held.count()).toBe(1));
    expect(api.updates[1]).toMatchObject({ revision: 2, query: { stages: [{ limit: 10 }] } });
    held.end();
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
    expect(screen.queryByText(/Someone/)).toBeNull();
    expect(api.questions.get(ID)).toMatchObject({
      name: "Ten orders",
      revision: 3,
      query: { ...counted, stages: [{ ...counted.stages[0], limit: 10 }] },
    });
  });

  it("never sends a save still waiting for its turn once the page is left", async () => {
    const { api, counted } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const held = api.wire.hold("PATCH", updates);
    const title = screen.getByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.type(title, "Ten orders");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    // The rename is on its way and the save waits for it. The person leaves, and says so.
    void app.router.navigate({ to: "/" });
    const asked = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(asked).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/"));

    held.end();
    await new Promise((done) => setTimeout(done, 50));
    // The rename was sent before they left and stands; the save was never sent.
    expect(api.updates).toEqual([{ revision: 1, name: "Ten orders" }]);
    expect(api.questions.get(ID)).toMatchObject({
      name: "Ten orders",
      revision: 2,
      query: counted,
    });
  });

  it("says that Save changes may still finish once it is with the server", async () => {
    const { api, counted } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const held = api.wire.hold("PATCH", updates);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    void app.router.navigate({ to: "/" });
    const asked = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    expect(asked.textContent).toContain("The save you sent may still finish.");
    await user.click(within(asked).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/"));

    held.end();
    // It was made, and is said to have been on the page they went to.
    expect(await screen.findByText(toastSaying("Saved “Order count”"))).toBeTruthy();
    expect(api.questions.get(ID)).toMatchObject({
      revision: 2,
      query: { ...counted, stages: [{ ...counted.stages[0], limit: 10 }] },
    });
    expect(app.router.state.location.pathname).toBe("/");
    await user.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe(`/question/${ID}`));
  });

  it("asks when what Save changes sent was undone since, and keeps the undoing as a change", async () => {
    const { api, counted } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const held = api.wire.hold("PATCH", updates);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    // The server has it already: a read in the background finds it before the save is answered.
    await reload(app, api);
    void app.router.navigate({ to: "/" });
    await screen.findByRole("alertdialog", { name: "Leave while saving?" });

    held.end();
    const asked = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(api.questions.get(ID)).toMatchObject({
      revision: 2,
      query: { stages: [{ ...counted.stages[0], limit: 10 }] },
    });
    await user.click(within(asked).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.questions.get(ID)).toMatchObject({ query: counted }));
    expect(app.router.state.location.pathname).toBe(`/question/${ID}`);
  });

  it("go in turn the other way: the rename waits for the save and goes on top of it", async () => {
    const { api } = countedShop(ID);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const held = api.wire.hold("PATCH", updates);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(held.count()).toBe(1));
    const title = screen.getByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.type(title, "Ten orders{Enter}");
    await new Promise((done) => setTimeout(done, 50));
    expect(api.updates).toHaveLength(1);
    expect(api.updates[0]).toMatchObject({ revision: 1, query: { stages: [{ limit: 10 }] } });

    held.release();
    await waitFor(() => expect(held.count()).toBe(1));
    expect(api.updates[1]).toEqual({ revision: 2, name: "Ten orders" });
    held.end();
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    expect(screen.queryByText(/Someone/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(api.questions.get(ID)).toMatchObject({ name: "Ten orders", revision: 3 });
  });

  it("still refuses a save that someone else got ahead of between them", async () => {
    const { api, counted } = countedShop(ID);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const held = api.wire.hold("PATCH", updates);
    const title = screen.getByRole("textbox", { name: "Question name" });
    await user.clear(title);
    await user.type(title, "Ten orders{Enter}");
    await waitFor(() => expect(held.count()).toBe(1));
    // The rename is made (revision 2); someone else saves after it (revision 3).
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    held.end();

    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toMatchObject({ revision: 2 });
    expect(await screen.findByRole("dialog", { name: THEIRS_FIRST })).toBeDefined();
    expect(api.questions.get(ID)).toMatchObject({
      name: "Ten orders",
      revision: 3,
      query: theirQuery(counted),
    });
  });

  it("puts a move in the same turn: Save changes after it goes on top of it", async () => {
    const { api } = countedShop(ID);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    const moved = api.wire.hold("POST", new RegExp(`/api/v1/questions/${ID}/move$`));
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Order count”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    await user.click(within(dialog).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(moved.count()).toBe(1));
    moved.end();
    await screen.findByText("Moved");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    expect(api.updates).toHaveLength(1);
    expect(api.updates[0]).toMatchObject({ revision: 2 });
    expect(api.questions.get(ID)).toMatchObject({ collectionId: OTHER_COLLECTION_ID, revision: 3 });
  });
});

describe("a copy of a question", () => {
  useBoxes(1200, 800);

  it("says which question it is of, at the revision the draft was started from", async () => {
    const { api, counted } = countedShop(ID);
    const app = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await addLimit(user);
    api.saveAsSomeoneElse(ID, { query: theirQuery(counted) });
    await reload(app, api);
    await user.click(await screen.findByRole("button", { name: "Save as new" }));
    const dialog = await screen.findByRole("dialog", { name: "Save as a new question" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).toMatchObject({ copyOf: { id: ID, revision: 1 } });
  });

  it("is of none where the question is new", async () => {
    const { api } = countedShop(ID);
    openQuestion(api, withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save question" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).not.toHaveProperty("copyOf");
  });
});

describe("a question an agent drafted", () => {
  useBoxes(1200, 800);
  const DRAFT = "0193b000-0000-7000-8000-0000000a9002";

  it("names the draft in the save of its changes, and in no save after", async () => {
    const { api, counted } = countedShop(ID);
    const drafted = { ...counted, stages: [{ ...counted.stages[0], limit: 10 }] };
    openQuestion(
      api,
      withDraft(`/question/${ID}`, { ...draftOf(drafted), revision: 1, fromDraft: DRAFT }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toMatchObject({ revision: 1, draftId: DRAFT });
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();

    await limitTo(user, 100);
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toMatchObject({ revision: 2 });
    expect(api.updates[1]).not.toHaveProperty("draftId");
  });

  it("names the draft in the save of it as a new question", async () => {
    const { api } = countedShop(ID);
    openQuestion(
      api,
      withDraft("/question/new", {
        ...draftOf(ordersQuery()),
        proposed: { name: "Orders, as drafted", collectionId: null },
        fromDraft: DRAFT,
      }),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save question" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).toMatchObject({ name: "Orders, as drafted", draftId: DRAFT });
  });
});
