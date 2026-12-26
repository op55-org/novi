import { questionRoutes, ROOT_COLLECTION_ID, searchRoutes } from "@novi/core";
import { act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiKey, call, questionQuery } from "../../src/api/index.ts";
import { FakeBrowserNovi } from "./fake.ts";
import { openTab } from "./harness.tsx";

/**
 * What a page shows is asked for while the page's code is on its way, once,
 * and only for a page that is being opened. Each page's code is held here
 * until a test lets it come; it comes once for the whole file, so the
 * tests of one page are in the order a person would meet them.
 */

const code = vi.hoisted(() => {
  const held = () => {
    let arrive = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    return { arrived, arrive };
  };
  return { dashboards: held(), questions: held() };
});

vi.mock("../../src/features/dashboards/index.tsx", async (importOriginal) => {
  const page = await importOriginal();
  await code.dashboards.arrived;
  return page as object;
});
vi.mock("../../src/features/questions/index.tsx", async (importOriginal) => {
  const page = await importOriginal();
  await code.questions.arrived;
  return page as object;
});

const DASHBOARD = /^\/api\/v1\/dashboards\/[^/]+$/;
const QUESTION = /^\/api\/v1\/questions\/[^/]+$/;
const READ_TOGETHER = /^\/api\/v1\/questions\/read$/;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

function office() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  api.grant(ana.id, ROOT_COLLECTION_ID, "edit");
  api.signedIn = ana.id;
  const dashboard = api.addThing("dashboard", "Weekly sales", ROOT_COLLECTION_ID);
  const question = api.addThing("question", "Orders by week", ROOT_COLLECTION_ID);
  return { api, dashboard, question };
}

describe("a page whose code is on its way", () => {
  it("stops reading what it would show when it is left first", async () => {
    const { api, question } = office();
    const read = api.wire.hold("GET", QUESTION);
    const tab = openTab(api, `/question/${question}`);
    await waitFor(() => expect(read.count()).toBe(1));

    act(() => void tab.app.router().navigate({ to: "/" }));

    await waitFor(() => expect(read.count()).toBe(0));
    expect(tab.path()).toBe("/");
    expect(api.callsTo("GET", QUESTION)).toHaveLength(1);
  });

  it("has its dashboard asked for already, and does not ask again", async () => {
    const { api, dashboard } = office();
    const tab = openTab(api, `/dashboard/${dashboard}`);
    await waitFor(() => expect(api.callsTo("GET", DASHBOARD)).toHaveLength(1));
    expect(tab.page().queryByRole("heading", { name: "Weekly sales" })).toBeNull();

    code.dashboards.arrive();

    await tab.page().findByRole("heading", { name: "Weekly sales" });
    expect(api.callsTo("GET", DASHBOARD)).toHaveLength(1);
  });
});

describe("a question the app holds, or is reading, for another page", () => {
  /** The app at a collection, with what a dashboard's page does to have the questions of its cards. */
  async function beside() {
    code.questions.arrive();
    const { api, question } = office();
    const tab = openTab(api, `/collection/${ROOT_COLLECTION_ID}`);
    await tab.page().findByRole("link", { name: "Orders by week" });
    const client = tab.app.queryClient();
    return {
      api,
      tab,
      question,
      entry: () => client.getQueryState(apiKey(questionRoutes.get, { params: { id: question } })),
      readForCard: () => client.fetchQuery(questionQuery(client, question)),
      open: (id = question) =>
        act(() => void tab.app.router().navigate({ to: "/question/$id", params: { id } })),
      recent: async () => (await call(searchRoutes.recents)).items.map((item) => item.name),
    };
  }

  it("shows nothing of it until its own request is answered, which records it as opened", async () => {
    const { api, tab, entry, readForCard, open, recent } = await beside();
    await act(readForCard);
    expect(entry()?.status).toBe("success");
    expect(await recent()).not.toContain("Orders by week");

    const own = api.wire.hold("GET", QUESTION);
    open();
    await waitFor(() => expect(own.count()).toBe(1));
    expect(entry()?.data).toBeUndefined();
    await waitFor(() => expect(tab.path()).toMatch(/^\/question\//));
    expect(tab.page().queryByRole("heading", { name: "Orders by week" })).toBeNull();

    own.end();
    await tab.page().findByRole("heading", { name: "Orders by week" });
    expect(api.callsTo("GET", QUESTION)).toHaveLength(1);
    expect(await recent()).toContain("Orders by week");
  });

  it("is not opened by an answer from before the person lost it", async () => {
    const { api, tab, entry, readForCard, open } = await beside();
    const ana = api.signedIn ?? "";
    const card = api.wire.hold("POST", READ_TOGETHER);
    const reading = readForCard().catch((error: unknown) => error);
    await waitFor(() => expect(card.count()).toBe(1));
    api.grant(ana, ROOT_COLLECTION_ID, "none");

    open();
    await tab.page().findByRole("heading", { name: "This question is not available" });
    card.end();

    // Whoever waited for the card's read has the answer to the page's.
    expect(await reading).toMatchObject({ code: "not-found" });
    expect(entry()?.data).toBeUndefined();
    expect(tab.page().queryByRole("heading", { name: "Orders by week" })).toBeNull();
  });

  it("is asked for when it is opened from another question, and not when its address changes", async () => {
    const { api, tab, question, readForCard, open } = await beside();
    const other = api.addThing("question", "Refunds by week", ROOT_COLLECTION_ID);
    open(other);
    await tab.page().findByRole("heading", { name: "Refunds by week" });
    await act(readForCard);
    const asked = (id: string) => api.callsTo("GET", new RegExp(`/questions/${id}$`)).length;
    expect(asked(question)).toBe(0);

    open();
    await tab.page().findByRole("heading", { name: "Orders by week" });
    expect(asked(question)).toBe(1);

    await act(() =>
      tab.app.router().navigate({
        to: "/question/$id",
        params: { id: question },
        search: { "~values": { region: "EMEA" } },
      }),
    );
    await act(() => tab.app.router().invalidate());
    expect(asked(question)).toBe(1);
  });
});

describe("a link pointed at", () => {
  it("reads nothing until it is followed, and then once", async () => {
    code.dashboards.arrive();
    const user = userEvent.setup();
    const { api, dashboard } = office();
    const tab = openTab(api, `/collection/${ROOT_COLLECTION_ID}`);
    const link = await tab.page().findByRole("link", { name: "Weekly sales" });

    await user.hover(link);
    // Longer than the router waits before it loads what a link pointed at leads to.
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    expect(api.callsTo("GET", DASHBOARD)).toHaveLength(0);

    await user.click(link);
    await tab.page().findByRole("heading", { name: "Weekly sales" });
    expect(tab.path()).toBe(`/dashboard/${dashboard}`);
    expect(api.callsTo("GET", DASHBOARD)).toHaveLength(1);
  });
});
