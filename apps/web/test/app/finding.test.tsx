import { metadataRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiQuery } from "../../src/api/index.ts";
import { observers } from "../observers.ts";
import { refuse } from "../wire.ts";
import { FakeBrowserNovi } from "./fake.ts";
import { openTab, type Tab } from "./harness.tsx";

/**
 * Finding what already exists: what Home shows each person, search and
 * lists that say where a thing is, the trail to a dashboard, and where
 * Admin opens.
 */

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

/** Bo, who may see what is in Our analytics, and a collection of it to put things in. */
function office(options: { isAdmin?: boolean } = {}) {
  const api = new FakeBrowserNovi();
  const bo = api.addPerson("Bo", options);
  const shop = api.addCollection("Shop", ROOT_COLLECTION_ID);
  api.grant(bo.id, ROOT_COLLECTION_ID, "view");
  api.signedIn = bo.id;
  return { api, bo, shop };
}

const ANY_TO_ASK = /^\/api\/v1\/question-data$/;

const main = (tab: Tab) => within(tab.page().getByRole("main"));

/** What a list of Home's says: each row's words, or null where there is no such list. */
const listed = (tab: Tab, name: string) => {
  const list = main(tab).queryByRole("list", { name });
  return (
    list &&
    within(list)
      .getAllByRole("listitem")
      .map((row) => row.textContent)
  );
};

/** Home once it is read, with what it offers to press. */
async function home(api: FakeBrowserNovi) {
  const tab = openTab(api, "/");
  await tab.page().findByRole("heading", { name: "Hello, Bo" });
  await waitFor(() => expect(main(tab).queryByRole("status")).toBeNull());
  return {
    tab,
    offers: () =>
      main(tab)
        .queryAllByRole("link")
        .filter((link) => link.closest("li") === null)
        .map((link) => link.textContent),
  };
}

describe("Home", () => {
  it("leads with the dashboards others share, then what was changed, for someone new", async () => {
    const { api, bo, shop } = office();
    api.addThing("dashboard", "Shop this year", shop, "2026-12-01T09:00:00.000Z");
    api.addThing("dashboard", "Company", ROOT_COLLECTION_ID, "2026-12-02T09:00:00.000Z");
    api.addThing("dashboard", "Mine alone", bo.personalCollectionId);
    api.addThing("question", "Revenue", shop, "2026-12-01T09:00:00.000Z");

    const { tab, offers } = await home(api);
    await waitFor(() =>
      expect(listed(tab, "Dashboards")).toEqual(["CompanyOur analytics", "Shop this yearShop"]),
    );
    expect(listed(tab, "Recently changed")?.[0]).toMatch(/^RevenueShop · /);
    expect(listed(tab, "Recently opened")).toBeNull();
    expect(offers()).toEqual([]);
    // The kind, which the icon alone shows, is said too.
    expect(main(tab).getByRole("link", { name: "Dashboard Company Our analytics" })).toBeTruthy();
  });

  it("lists what the person opened, and nothing of it twice", async () => {
    const { api, bo, shop } = office();
    const first = api.addThing("dashboard", "Shop this year", shop, "2026-12-01T09:00:00.000Z");
    api.addThing("dashboard", "Company", shop, "2026-12-02T09:00:00.000Z");
    const own = api.addThing("question", "My margin", bo.personalCollectionId);
    api.opened(bo.id, own);
    api.opened(bo.id, first);

    const { tab } = await home(api);
    await waitFor(() =>
      expect(listed(tab, "Dashboards")).toEqual(["Shop this yearShop", "CompanyShop"]),
    );
    expect(listed(tab, "Recently opened")).toHaveLength(1);
    expect(listed(tab, "Recently opened")?.[0]).toMatch(/^My marginMy items · /);
    expect(listed(tab, "Recently changed")).toBeNull();
  });

  it("shows what was opened since, on the way back to it", async () => {
    const { api, shop } = office();
    const later = api.addThing("dashboard", "Before", shop, "2026-12-01T09:00:00.000Z");
    api.addThing("dashboard", "After", shop, "2026-12-02T09:00:00.000Z");
    const { tab } = await home(api);
    await waitFor(() => expect(listed(tab, "Dashboards")).toEqual(["AfterShop", "BeforeShop"]));
    const router = tab.app.router();
    await router.navigate({ to: "/dashboard/$id", params: { id: later } });
    await tab.page().findByRole("heading", { name: "Before" });
    await router.navigate({ to: "/" });
    await tab.page().findByRole("heading", { name: "Hello, Bo" });
    await waitFor(() => expect(listed(tab, "Dashboards")).toEqual(["BeforeShop", "AfterShop"]));
  });

  it("leads to every dashboard where it does not list them all", async () => {
    const user = userEvent.setup();
    const { api, shop } = office();
    for (let n = 1; n <= 9; n++) api.addThing("dashboard", `Board ${n}`, shop);
    const { tab } = await home(api);
    await user.click(await main(tab).findByRole("link", { name: "All dashboards" }));
    await tab.page().findByRole("heading", { name: "Dashboards", level: 1 });
    await waitFor(() => expect(listed(tab, "Dashboards")).toHaveLength(9));
    await user.type(main(tab).getByRole("searchbox", { name: "Search dashboards" }), "board 7");
    await waitFor(() => expect(listed(tab, "Dashboards")).toEqual(["Board 7Shop"]));
  });

  describe("with nothing to list", () => {
    it.each([
      ["someone who may not build questions", false, "No dashboards yet.", []],
      ["someone who may", true, "Ask your first question", ["New question"]],
    ])("offers %s what they can do", async (_who, builds, title, offered) => {
      const { api } = office();
      if (builds) api.addSource("Shop data");
      const { tab, offers } = await home(api);
      expect(await main(tab).findByRole("heading", { name: title })).toBeTruthy();
      expect(offers()).toEqual(offered);
    });

    it("offers a question where whether there is data could not be read", async () => {
      const { api } = office();
      // It is asked again, and that answer does not come.
      api.wire.interrupt("GET", ANY_TO_ASK, () => {
        setTimeout(() => api.wire.hold("GET", ANY_TO_ASK));
        return refuse(503, "unavailable", "Try again.");
      });
      const tab = openTab(api, "/");
      expect(await tab.page().findByRole("link", { name: "New question" })).toBeTruthy();
    });

    it("waits for the answer to whether there is data, rather than change what it says", async () => {
      const { api } = office();
      api.addSource("Shop data");
      const held = api.wire.hold("GET", ANY_TO_ASK);
      const tab = openTab(api, "/");
      await tab.page().findByRole("heading", { name: "Hello, Bo" });
      await waitFor(() => expect(api.callsTo("GET", /^\/api\/v1\/home$/)).toHaveLength(1));
      expect(main(tab).queryByText("No dashboards yet.")).toBeNull();
      held.end();
      expect(await main(tab).findByRole("link", { name: "New question" })).toBeTruthy();
      expect(main(tab).queryByText("No dashboards yet.")).toBeNull();
    });
  });

  describe("while there is nothing but the sample data", () => {
    it("leads an administrator to the choice of engine, above what there is", async () => {
      const user = userEvent.setup();
      const { api, shop } = office({ isAdmin: true });
      api.sampleId = api.addSource("Shop, for trying").id;
      api.addThing("dashboard", "Shop this year", shop);
      const { tab, offers } = await home(api);
      expect(await main(tab).findByRole("heading", { name: "Connect your data" })).toBeTruthy();
      expect(offers()).toEqual(["Add a data source", "New question"]);
      expect(listed(tab, "Dashboards")).toHaveLength(1);
      await user.click(main(tab).getByRole("link", { name: "Add a data source" }));
      await waitFor(() => expect(tab.path()).toBe("/admin/datasources/new"));
    });

    it("says it once where there is nothing else to show", async () => {
      const { api } = office({ isAdmin: true });
      const { tab, offers } = await home(api);
      expect(await main(tab).findByRole("heading", { name: "Connect your data" })).toBeTruthy();
      // No source at all: no question to offer either.
      expect(offers()).toEqual(["Add a data source"]);
      expect(main(tab).queryByRole("heading", { name: /first question|No dashboards/ })).toBeNull();
    });

    it("says nothing of it once there is more, or to someone who may not add any", async () => {
      const more = office({ isAdmin: true });
      more.api.addSource("Warehouse");
      const first = await home(more.api);
      await main(first.tab).findByRole("heading", { name: "Ask your first question" });
      expect(main(first.tab).queryByText("Connect your data")).toBeNull();
      first.tab.view.unmount();

      const reader = office();
      const second = await home(reader.api);
      await main(second.tab).findByRole("heading", { name: "No dashboards yet." });
      expect(main(second.tab).queryByText("Connect your data")).toBeNull();
    });
  });
});

describe("a new question", () => {
  /** What makes the answer to whether there is any data; Bo may build on a source in each but the first. */
  const WAYS: Record<string, (api: FakeBrowserNovi) => void> = {
    "to no one without a data source": () => {},
    "to no one whose data sources hold nothing": (api) => {
      api.empty.add(api.addSource("Nothing yet").id);
    },
    "to someone with data": (api) => void api.addSource("Shop data"),
    "while whether there is any is not known": (api) => void api.wire.hold("GET", ANY_TO_ASK),
    "where that could not be read": (api) =>
      api.wire.failWhile("GET", ANY_TO_ASK, () => refuse(503, "unavailable", "Try again.")),
  };
  it.each([
    ["to no one without a data source", false],
    ["to no one whose data sources hold nothing", false],
    ["to someone with data", true],
    ["while whether there is any is not known", true],
    ["where that could not be read", true],
  ])("is offered in New and in search %s: %s", async (way, builds) => {
    const user = userEvent.setup();
    const { api, shop } = office();
    api.addThing("dashboard", "Shop this year", shop);
    WAYS[way]?.(api);
    const { tab } = await home(api);
    await waitFor(() => expect(listed(tab, "Dashboards")).toHaveLength(1));
    await waitFor(() => expect(api.callsTo("GET", ANY_TO_ASK)).not.toHaveLength(0));
    await user.click(tab.page().getByRole("button", { name: "New" }));
    await screen.findByRole("menuitem", { name: "Dashboard" });
    expect(screen.queryByRole("menuitem", { name: "Question" }) !== null).toBe(builds);
    await user.keyboard("{Escape}");
    await user.click(tab.page().getByRole("button", { name: "Search" }));
    await screen.findByRole("option", { name: "New dashboard" });
    expect(screen.queryByRole("option", { name: "New question" }) !== null).toBe(builds);
  });
});

it("offers a question once asking again whether there is data fails, whatever was said before", async () => {
  const user = userEvent.setup();
  const { api } = office();
  const { tab } = await home(api);
  await main(tab).findByRole("heading", { name: "No dashboards yet." });
  const offered = async () => {
    await user.click(tab.page().getByRole("button", { name: "New" }));
    await screen.findByRole("menuitem", { name: "Dashboard" });
    const there = screen.queryByRole("menuitem", { name: "Question" }) !== null;
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    return there;
  };
  expect(await offered()).toBe(false);
  const ask = (retry: number) =>
    tab.app.queryClient().prefetchQuery({
      ...apiQuery(metadataRoutes.anyToAsk),
      staleTime: 0,
      retry,
      retryDelay: 0,
    });

  // It failed, and is being tried again.
  api.wire.interrupt("GET", ANY_TO_ASK, () => refuse(503, "unavailable", "Try again."));
  const again = api.wire.hold("GET", ANY_TO_ASK);
  const asked = ask(1);
  await waitFor(() => expect(again.count()).toBe(1));
  const before = api.callsTo("GET", ANY_TO_ASK).length;
  again.release();
  await waitFor(() => expect(api.callsTo("GET", ANY_TO_ASK)).toHaveLength(before + 1));
  expect(await offered()).toBe(true);
  // The answer to that says no again.
  again.end();
  await asked;
  expect(await offered()).toBe(false);

  // It failed for good.
  api.wire.failWhile("GET", ANY_TO_ASK, () => refuse(503, "unavailable", "Try again."));
  await ask(0);
  expect(await offered()).toBe(true);
});

describe("search", () => {
  it("says where each thing is, its kind with its icon, and one's own collection as My items", async () => {
    const user = userEvent.setup();
    const { api, bo, shop } = office();
    api.addThing("question", "Revenue", bo.personalCollectionId);
    api.addThing("question", "Revenue", shop);
    api.addThing("dashboard", "Revenue", shop);
    const { tab } = await home(api);
    await user.click(tab.page().getByRole("button", { name: "Search" }));
    await user.type(await screen.findByRole("combobox"), "revenue");
    const group = await screen.findByRole("group", { name: "Found" });
    expect(
      within(group)
        .getAllByRole("option")
        .map((option) => [
          within(option).getByRole("img").getAttribute("aria-label"),
          option.textContent,
        ]),
    ).toEqual([
      ["Dashboard", "RevenueShop"],
      ["Question", "RevenueShop"],
      ["Question", "RevenueMy items"],
    ]);
  });

  it("gives a description after the place only where the words are in it alone", async () => {
    const user = userEvent.setup();
    const { api, shop } = office();
    const describe = (id: string, description: string) =>
      Object.assign(api.things.get(id) ?? {}, { description });
    describe(api.addThing("question", "Churn", shop), "Churn of the shop");
    describe(api.addThing("question", "Who left", shop), "Customers lost, or churn");
    const { tab } = await home(api);
    await user.click(tab.page().getByRole("button", { name: "Search" }));
    await user.type(await screen.findByRole("combobox"), "churn");
    const group = await screen.findByRole("group", { name: "Found" });
    expect(
      within(group)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["ChurnShop", "Who leftShop · Customers lost, or churn"]);
  });
});

describe("a dashboard", () => {
  it("has the trail to its collection, which the sidebar marks", async () => {
    const { api, shop } = office();
    const board = api.addThing("dashboard", "Shop this year", shop);
    const tab = openTab(api, `/dashboard/${board}`);
    await tab.page().findByRole("heading", { name: "Shop this year" });
    const trail = await tab.page().findByRole("navigation", { name: "Breadcrumbs" });
    expect(
      within(trail)
        .getAllByRole("listitem")
        .map((step) => step.textContent),
    ).toEqual(["Our analytics", "Shop", "Shop this year"]);
    const nav = within(tab.page().getByRole("navigation", { name: "Main" }));
    await waitFor(() =>
      expect(nav.getByRole("link", { name: "Shop" }).getAttribute("aria-current")).toBe("true"),
    );
    expect(
      nav.getByRole("link", { name: "Our analytics" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("is shown in its collection in the sidebar, at each level past the first part, once", async () => {
    const user = userEvent.setup();
    const { api } = office();
    for (let n = 10; n < 70; n++) api.addCollection(`Area ${n}`, ROOT_COLLECTION_ID);
    const far = api.addCollection("Z reports", ROOT_COLLECTION_ID);
    for (let n = 10; n < 70; n++) api.addCollection(`Week ${n}`, far);
    const last = api.addCollection("Z last", far);
    const board = api.addThing("dashboard", "Shop this year", last);
    const tab = openTab(api, `/dashboard/${board}`);
    const nav = within(await tab.page().findByRole("navigation", { name: "Main" }));
    const mark = await nav.findByRole("link", { name: "Z last" });
    expect(mark.getAttribute("aria-current")).toBe("true");
    const order = () =>
      nav.getAllByRole("link", { name: /^(Area|Week|Z) / }).map((link) => link.textContent);
    const names = (word: string, to: number) =>
      Array.from({ length: to - 10 }, (_, n) => `${word} ${n + 10}`);
    expect(order()).toEqual([...names("Area", 60), "Z reports", ...names("Week", 60), "Z last"]);

    // What is not read yet comes before it, and so does the button that asks for it.
    const more = nav.getAllByRole("button", { name: "Show more" });
    expect(more).toHaveLength(2);
    expect(more[0]?.closest("li")?.nextElementSibling?.contains(mark)).toBe(true);
    // Its own part, read later, puts it nowhere else and shows it no second time.
    for (const button of more) await user.click(button);
    await waitFor(() =>
      expect(order()).toEqual([...names("Area", 70), "Z reports", ...names("Week", 70), "Z last"]),
    );
    expect(nav.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(nav.getByRole("link", { name: "Z last" })).toBe(mark);
  });

  it.each([
    ["a level it is past the first part of", true, () => ROOT_COLLECTION_ID],
    ["a level above the one it is in", true, (own: string) => own],
    ["a level under it", false, () => null],
  ])("keeps its place in the sidebar as %s is scrolled past", async (_, keeps, placeIn) => {
    const { api, bo } = office();
    const seen = observers();
    vi.stubGlobal("IntersectionObserver", seen.Observer);
    for (let n = 10; n < 70; n++) api.addCollection(`Area ${n}`, ROOT_COLLECTION_ID);
    const parent = placeIn(bo.personalCollectionId);
    // With no other place, it is the root's own, whose level stands under it.
    const at = parent ? api.addCollection("Z reports", parent) : ROOT_COLLECTION_ID;
    const tab = openTab(api, `/collection/${at === ROOT_COLLECTION_ID ? "root" : at}`);
    const nav = within(await tab.page().findByRole("navigation", { name: "Main" }));
    await nav.findByRole("button", { name: "Show more" });
    if (parent) await nav.findByRole("link", { name: "Z reports" });
    act(() => seen.show(".ui-load-more"));
    if (!keeps) await nav.findByRole("link", { name: "Area 69" });
    // Asking is at once: a part that were read would be on its way.
    const parts = api.callsTo("GET", new RegExp(`/${ROOT_COLLECTION_ID}/children$`));
    expect(parts).toHaveLength(keeps ? 1 : 2);
  });

  it("is marked under the first collection the person may see, and nothing asks for one they may not", async () => {
    const { api, bo } = office();
    for (let n = 10; n < 70; n++) api.addCollection(`Area ${n}`, ROOT_COLLECTION_ID);
    const hidden = api.addCollection("Z restricted", ROOT_COLLECTION_ID);
    api.grant(bo.id, hidden, "none");
    const team = api.addCollection("Team", hidden);
    api.grant(bo.id, team, "view");
    const board = api.addThing("dashboard", "Shop this year", team);
    const tab = openTab(api, `/dashboard/${board}`);
    const nav = within(await tab.page().findByRole("navigation", { name: "Main" }));
    await waitFor(() =>
      expect(nav.getByRole("link", { name: "Team" }).getAttribute("aria-current")).toBe("true"),
    );
    await nav.findByRole("link", { name: "Area 10" });
    expect(api.callsTo("GET", new RegExp(hidden))).toEqual([]);
  });
});

describe("Admin", () => {
  it("opens on the first area the person may administer", async () => {
    const { api } = office({ isAdmin: true });
    const tab = openTab(api, "/admin");
    await tab.page().findByRole("heading", { name: "Data sources" });
    expect(tab.path()).toBe("/admin/datasources");
  });

  it("refuses at its own address whoever may administer nothing", async () => {
    const { api } = office();
    const tab = openTab(api, "/admin");
    expect(await tab.page().findByRole("heading", { name: /access/ })).toBeTruthy();
    expect(tab.path()).toBe("/admin");
  });
});
