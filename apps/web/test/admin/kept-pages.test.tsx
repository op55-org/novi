import { ROOT_COLLECTION_ID } from "@novi/core";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeBrowserNovi } from "../app/fake.ts";
import { refuse } from "../wire.ts";
import { engine } from "./engines.ts";
import { FakeNovi, field, openApp, savedSource, table } from "./harness.tsx";
import { warehouse as permissions } from "./people/helpers.ts";
import { FakeSignInNovi } from "./sign-in/fake.ts";

/**
 * Every page keeps what it shows when the server cannot be asked again, by
 * one rule (`keptRead`): what was there is the same thing still, one line
 * says it could not be read again, and Retry there asks for it. One that
 * is refused is closed, and stays closed until it is read.
 */

afterEach(() => vi.unstubAllGlobals());

const BEHIND = "Novi could not read this page again.";

type Fake = Parameters<typeof openApp>[1];

const RESTARTING = refuse(503, "unavailable", "Novi's server is restarting. Try again.");

/** `fake`, whose server can be told to answer every read the same, but who the person is. */
function restarting(fake: Fake) {
  let every: ReturnType<typeof refuse> | null = null;
  const fetch: typeof globalThis.fetch = (input, init) => {
    const { pathname } = new URL(String(input), "http://novi.test");
    const reads = (init?.method ?? "GET") === "GET";
    if (every && reads && !/\/(me|auth\/status)$/.test(pathname)) {
      return Promise.resolve(Response.json(every.body, { status: every.status }));
    }
    return fake.fetch(input, init);
  };
  return {
    fetch: fetch as Fake["fetch"],
    set answers(answer: ReturnType<typeof refuse> | null) {
      every = answer;
    },
  };
}

function sources() {
  const api = new FakeNovi();
  const source = savedSource(engine("postgres"), { name: "Warehouse" });
  const orders = table(source.id, "orders", [field("status")], { displayName: "Orders" });
  api.seed(source, [orders]);
  return { api, source, orders };
}

function office() {
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  api.signedIn = ana.id;
  return { api, ana };
}

const PAGES: Record<string, () => { api: Fake; path: string; shown: () => Promise<Element> }> = {
  "the data sources": () => ({
    api: sources().api,
    path: "/admin/datasources",
    shown: () => screen.findByRole("link", { name: "Warehouse" }),
  }),
  "a data source": () => {
    const { api, source } = sources();
    return {
      api,
      path: `/admin/datasources/${source.id}`,
      shown: () => screen.findByRole("textbox", { name: "Name" }),
    };
  },
  "a new data source": () => ({
    api: new FakeNovi(),
    path: "/admin/datasources/new?engine=postgres",
    shown: () => screen.findByRole("textbox", { name: "Name" }),
  }),
  "the data model's sources": () => ({
    api: sources().api,
    path: "/admin/data-model",
    shown: () => screen.findByRole("link", { name: /Warehouse/ }),
  }),
  "a table of the data model": () => {
    const { api, source, orders } = sources();
    return {
      api,
      path: `/admin/data-model/${source.id}/${orders.id}`,
      shown: () => screen.findByRole("textbox", { name: "Description of Orders" }),
    };
  },
  "the groups": () => ({
    api: permissions().api,
    path: "/admin/groups",
    shown: () => screen.findByRole("link", { name: "Support" }),
  }),
  "a group": () => {
    const { api, support } = permissions();
    return {
      api,
      path: `/admin/groups/${support.id}`,
      shown: () => screen.findByRole("heading", { name: "Support" }),
    };
  },
  "a person": () => {
    const { api } = permissions();
    const [someone] = api.people.keys();
    return {
      api,
      path: `/admin/people/${someone}`,
      shown: () => screen.findByRole("textbox", { name: "Name" }),
    };
  },
  everyone: () => ({
    api: permissions().api,
    path: "/admin/people",
    shown: () => screen.findByRole("table"),
  }),
  "the permissions on data": () => ({
    api: permissions().api,
    path: "/admin/permissions",
    shown: async () => (await screen.findAllByText("Analysts"))[0] as Element,
  }),
  "what one person may do": () => {
    const { api, source } = permissions();
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" });
    return {
      api,
      path: `/admin/permissions/access?person=${lena.id}&source=${source.id}`,
      shown: () => screen.findByRole("table"),
    };
  },
  "the activity": () => ({
    api: permissions().api,
    path: "/admin/activity",
    shown: () => screen.findByText("Nothing was done that matches."),
  }),
  "the settings for subscriptions": () => {
    const api = new FakeBrowserNovi();
    const ada = api.addPerson("Ada", { isAdmin: true });
    api.signedIn = ada.id;
    api.reports.ready = true;
    api.reports.add(ada.id, {
      version: 1,
      item: { kind: "dashboard", id: api.addThing("dashboard", "Sales", ROOT_COLLECTION_ID) },
      channel: "test",
      people: [ada.id],
      groups: [],
      csv: false,
      schedule: { frequency: "daily", hour: 8, minute: 0 },
      tabId: null,
      parameters: {},
    });
    return {
      api,
      path: "/admin/subscriptions",
      shown: () => screen.findByRole("article", { name: /Sales/ }),
    };
  },
  "the permissions on collections": () => ({
    api: permissions().api,
    path: "/admin/permissions/collections",
    shown: async () => (await screen.findAllByText("Our analytics"))[0] as Element,
  }),
  "the settings": () => ({
    api: permissions().api,
    path: "/admin/settings",
    shown: () => screen.findByRole("textbox", { name: "Site name" }),
  }),
  "the settings for agents": () => ({
    api: permissions().api,
    path: "/admin/agents",
    shown: () => screen.findByRole("switch", { name: "Agents may connect" }),
  }),
  "the ways to sign in": () => ({
    api: new FakeSignInNovi(),
    path: "/admin/sign-in",
    shown: () => screen.findByText("No sign-in providers yet"),
  }),
  "a new way to sign in": () => ({
    api: new FakeSignInNovi(),
    path: "/admin/sign-in/new?type=oidc",
    shown: () => screen.findByRole("textbox", { name: /^Name/ }),
  }),
  "a way to sign in": () => {
    const api = new FakeSignInNovi();
    const okta = api.addProvider({ name: "Okta" });
    return {
      api,
      path: `/admin/sign-in/${okta.id}`,
      shown: () => screen.findByRole("textbox", { name: /^Name/ }),
    };
  },
  "the person's account": () => ({
    api: office().api,
    path: "/account",
    shown: () => screen.findByRole("button", { name: "New token" }),
  }),
  home: () => {
    const { api, ana } = office();
    const weekly = api.addThing("question", "Weekly report", ana.personalCollectionId);
    api.recents.set(ana.id, [weekly]);
    return { api, path: "/", shown: () => screen.findByRole("link", { name: /Weekly report/ }) };
  },
  "the data to browse": () => ({
    api: office().api,
    path: "/browse",
    shown: () => screen.findByText("No data sources yet"),
  }),
  "the trash": () => ({
    api: office().api,
    path: "/trash",
    shown: () => screen.findByText("The trash is empty"),
  }),
};

describe("a page that cannot be read again", () => {
  it.each(Object.keys(PAGES))(
    "%s: stays, says so in one line, and is read by Retry",
    async (name) => {
      const user = userEvent.setup();
      const page = PAGES[name]?.();
      if (!page) throw new Error(`No page ${name}.`);
      const server = restarting(page.api);
      const { queryClient } = openApp(page.path, server);
      const shown = await page.shown();

      server.answers = RESTARTING;
      await act(() => queryClient.refetchQueries());
      expect(await screen.findAllByText(BEHIND)).toHaveLength(1);
      expect(await page.shown()).toBe(shown);

      server.answers = null;
      const line = screen.getByText(BEHIND);
      await user.click(line.querySelector("button") as HTMLElement);
      await waitFor(() => expect(screen.queryByText(BEHIND)).toBeNull());
      expect(await page.shown()).toBe(shown);
    },
  );

  it.each(
    Object.keys(PAGES).flatMap((name) => [
      [name, "refused", refuse(403, "forbidden", "Not for you.")] as const,
      [name, "gone", refuse(404, "not-found", "It is gone.")] as const,
    ]),
  )(
    "%s: once %s, shows nothing of it until it is read, though asking again fails",
    async (name, _how, refusal) => {
      const page = PAGES[name]?.();
      if (!page) throw new Error(`No page ${name}.`);
      const server = restarting(page.api);
      const { queryClient } = openApp(page.path, server);
      const shown = await page.shown();
      const words = shown.textContent;

      server.answers = refusal;
      await act(() => queryClient.refetchQueries());
      await waitFor(() => expect(shown.isConnected).toBe(false));

      for (const _again of [1, 2]) {
        server.answers = RESTARTING;
        await act(() => queryClient.refetchQueries());
        expect(screen.queryByText(BEHIND)).toBeNull();
        expect(shown.isConnected).toBe(false);
        if (words) expect(document.querySelector("main")?.textContent).not.toContain(words);
      }

      server.answers = null;
      await act(() => queryClient.refetchQueries());
      expect(await page.shown()).toBeDefined();
    },
  );
});
