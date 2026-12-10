import { questionRoutes, type StructuredQuery } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { ANA, BO, FakeQuestionApi, openQuestion, PASSWORD, savedQuestion } from "./harness.tsx";

/**
 * A draft belongs to its person. When their session ends without their
 * asking (it expired, or was ended elsewhere, and a request found out),
 * the tab keeps their drafts and whose they are, and drops everything
 * else at once; signing in again as them goes back to where they were,
 * with the draft. Anyone else's sign-in forgets the drafts before anything
 * reads them, and so does the person's own sign-out.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
});

const ID = "0193b000-0000-7000-8000-00000000b801";
type User = ReturnType<typeof userEvent.setup>;

/** Count of rows from Orders, saved at revision 1 in Ana's collection. */
function shop() {
  const api = new FakeQuestionApi();
  const counted: StructuredQuery = {
    ...ordersQuery(),
    stages: [{ aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] }],
  };
  api.questions.set(ID, savedQuestion(ID, "Order count", counted));
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[42]]);
  return api;
}

async function limitTo(user: User, rows: 10 | 100) {
  await user.click(await screen.findByRole("button", { name: /^(Limit the rows|Row limit)/ }));
  const editor = await screen.findByRole("dialog", { name: "Row limit" });
  await user.click(within(editor).getByRole("button", { name: `First ${rows} rows` }));
}

async function signInAs(user: User, who: typeof ANA) {
  await user.type(await screen.findByLabelText("Email"), who.user.email);
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
}

/** Everything the tab keeps in session storage, as text. */
const storedText = () => JSON.stringify(Object.entries(sessionStorage));

const path = (tab: ReturnType<typeof openQuestion>) => tab.app.location().pathname;

/** A read in the background finds the session over; the page goes to sign in. */
async function endingFoundBy(tab: ReturnType<typeof openQuestion>) {
  await act(() => tab.app.queryClient().invalidateQueries());
  await waitFor(() => expect(path(tab)).toBe("/auth/sign-in"));
}

/** Ana's unsaved change of the question: the first 10 rows. */
async function anaChangesIt(user: User) {
  await screen.findByRole("textbox", { name: "Question name" });
  await limitTo(user, 10);
  await screen.findByRole("button", { name: "Save changes" });
}

describe("a session that ends without the person's asking", () => {
  useBoxes(1200, 800);

  it("keeps their unsaved question, and brings it back when they sign in again", async () => {
    const api = shop();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await anaChangesIt(user);

    // The session is ended elsewhere; the next request, a read in the background, finds out.
    api.person = null;
    await endingFoundBy(tab);
    // Everything else went at once: the answers, and what the page showed.
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(JSON.stringify(tab.app.queryClient().getQueryCache().getAll())).not.toContain(
      "Order count",
    );

    await signInAs(user, ANA);
    await waitFor(() => expect(path(tab)).toBe(`/question/${ID}`));
    expect(await screen.findByRole("button", { name: "Save changes" })).toBeDefined();
    expect(await screen.findByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();
    expect(screen.queryByText("This unsaved question is not here.")).toBeNull();

    // It saves from the revision it was started from.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.questions.get(ID)?.revision).toBe(2));
    expect(api.updates.at(-1)).toMatchObject({ revision: 1 });
  });

  it("keeps a name sent and not saved, and asks again about it after the sign-in", async () => {
    const api = shop();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const title = (await screen.findByRole("textbox", {
      name: "Question name",
    })) as HTMLInputElement;
    await user.click(title);
    await user.clear(title);
    await user.keyboard("Mine");
    api.saveAsSomeoneElse(ID, { name: "Theirs" });
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Someone else saved this question" });

    api.person = null;
    await endingFoundBy(tab);
    expect(await screen.findByText(/Your unsaved changes are kept\./)).toBeDefined();

    await signInAs(user, ANA);
    await waitFor(() => expect(path(tab)).toBe(`/question/${ID}`));
    const again = await screen.findByRole("dialog", { name: "Someone else saved this question" });
    expect(
      (screen.getByRole("textbox", { name: "Question name", hidden: true }) as HTMLInputElement)
        .value,
    ).toBe("Mine");
    await user.click(
      within(again).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(api.questions.get(ID)?.name).toBe("Mine"));
    expect(api.updates.at(-1)).toEqual({ revision: 2, name: "Mine" });
  });

  it("forgets it before anyone else who signs in next reads anything", async () => {
    const api = shop();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await anaChangesIt(user);
    const draftAt = tab.app.location().href;

    api.person = null;
    await endingFoundBy(tab);
    // Until someone signs in, the tab keeps it, and nothing shows it.
    expect(Object.keys(sessionStorage).some((key) => key.startsWith("novi.question-draft."))).toBe(
      true,
    );

    await signInAs(user, BO);
    await waitFor(() => expect(path(tab)).toBe("/"));
    expect(Object.keys(sessionStorage).some((key) => key.startsWith("novi.question-draft."))).toBe(
      false,
    );
    expect(storedText()).not.toContain(ANA.user.id);

    // Bo opens the address Ana's draft had: the question as saved, and nothing of hers.
    await act(() => tab.app.router().history.push(draftAt));
    expect(await screen.findByRole("textbox", { name: "Question name" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Row limit/ })).toBeNull();
    expect(screen.queryByText("This unsaved question is not here.")).toBeNull();
  });

  it("drops the answer of a save on its way, and finds the save made when the person is back", async () => {
    const api = shop();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await anaChangesIt(user);

    // The save reaches the server, which makes it; its answer is late.
    const saves = api.wire.hold("PATCH", new RegExp(`/api/v1/questions/${ID}$`));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saves.count()).toBe(1));
    expect(api.questions.get(ID)?.revision).toBe(2);

    // The session ends elsewhere; a read in the background finds out.
    api.person = null;
    void tab.app
      .queryClient()
      .invalidateQueries({ queryKey: apiKey(questionRoutes.get, { params: { id: ID } }) });
    await waitFor(() => expect(path(tab)).toBe("/auth/sign-in"));
    saves.end();
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(screen.queryByText("Saved")).toBeNull();
    expect(path(tab)).toBe("/auth/sign-in");

    // Back as herself: the question as her save made it, with nothing unsaved, and no second save.
    await signInAs(user, ANA);
    await waitFor(() => expect(path(tab)).toBe(`/question/${ID}`));
    expect(await screen.findByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
    expect(api.updates).toHaveLength(1);
  });

  it("keeps the draft whose save was refused as signed out, to save once the person is back", async () => {
    const api = shop();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await anaChangesIt(user);

    api.person = null;
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(path(tab)).toBe("/auth/sign-in"));
    expect(api.questions.get(ID)?.revision).toBe(1);

    await signInAs(user, ANA);
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.questions.get(ID)?.revision).toBe(2));
    expect(api.questions.get(ID)?.query).toMatchObject({ stages: [{ limit: 10 }] });
  });
});

describe("the person's own sign-out", () => {
  useBoxes(1200, 800);

  it("forgets their drafts in the tab", async () => {
    const api = shop();
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await anaChangesIt(user);
    const draftAt = tab.app.location().href;
    expect(storedText()).toMatch(/limit\W+10/);

    await user.click(screen.getByRole("button", { name: /^Account menu for/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(path(tab)).toBe("/auth/sign-in"));
    expect(Object.keys(sessionStorage).filter((key) => key.startsWith("novi."))).toEqual([]);

    // Signing in again finds nothing of it: the address of the draft opens the question as saved.
    await signInAs(user, ANA);
    await waitFor(() => expect(path(tab)).toBe("/"));
    await act(() => tab.app.router().history.push(draftAt));
    expect(await screen.findByRole("textbox", { name: "Question name" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});
