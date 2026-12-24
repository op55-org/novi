import { questionRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiQuery } from "../../src/api/index.ts";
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

describe("a question the app holds already", () => {
  it("is asked for once more when it is opened, which is what records that it was", async () => {
    const { api, question } = office();
    const tab = openTab(api, `/collection/${ROOT_COLLECTION_ID}`);
    await tab.page().findByRole("link", { name: "Orders by week" });
    // As a dashboard's page leaves the questions of its cards: read a moment ago.
    await act(() =>
      tab.app.queryClient().fetchQuery(apiQuery(questionRoutes.get, { params: { id: question } })),
    );
    const before = api.callsTo("GET", QUESTION).length;

    act(() => void tab.app.router().navigate({ to: "/question/$id", params: { id: question } }));

    await waitFor(() => expect(api.callsTo("GET", QUESTION)).toHaveLength(before + 1));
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
