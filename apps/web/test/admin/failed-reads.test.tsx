import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Answer, refuse } from "../wire.ts";
import { engine } from "./engines.ts";
import { FakeNovi, openApp, savedSource } from "./harness.tsx";
import { warehouse } from "./people/helpers.ts";
import { FakeSignInNovi } from "./sign-in/fake.ts";

/** What each administration page says when the server refuses, fails, or does not have what it reads. */

afterEach(() => {
  vi.unstubAllGlobals();
});

type Opened = { api: Pick<FakeNovi, "fetch">; path: string };

/** A heading as the page shows it: its words, and its level in the page's outline. */
interface Shown {
  name: string;
  level: 1 | 2;
}

interface Page {
  page: string;
  start: () => Opened;
  /** The path of the read that is refused, or fails. */
  read: RegExp;
  noAccess: Shown;
  failed: Shown;
  missing?: Shown;
}

const people = (path: string) => (): Opened => ({ api: warehouse().api, path });

function aPerson(): Opened {
  const { api } = warehouse();
  const person = api.addPerson({ name: "Mira", email: "mira@example.com" });
  return { api, path: `/admin/people/${person.id}` };
}

function dataSource(): Opened {
  const api = new FakeNovi();
  const source = savedSource(engine("sqlite"), { settings: { file: "shop.db" } });
  api.seed(source);
  return { api, path: `/admin/data-model/${source.id}` };
}

function signIn(path: (id: string) => string) {
  return (): Opened => {
    const api = new FakeSignInNovi();
    return { api, path: path(api.addProvider({ name: "Okta" }).id) };
  };
}

const PAGES: Page[] = [
  {
    page: "agents",
    start: people("/admin/agents"),
    read: /^\/api\/v1\/agents\/settings$/,
    noAccess: { name: "You don't have access to agents", level: 2 },
    failed: { name: "Novi could not load the settings", level: 2 },
  },
  {
    page: "settings",
    start: people("/admin/settings"),
    read: /^\/api\/v1\/settings\/all$/,
    noAccess: { name: "You don't have access to settings", level: 2 },
    failed: { name: "Novi could not load the settings", level: 2 },
  },
  {
    page: "activity",
    start: people("/admin/activity"),
    read: /^\/api\/v1\/activity$/,
    noAccess: { name: "You don't have access to the activity", level: 2 },
    failed: { name: "Novi could not load the activity", level: 2 },
  },
  {
    page: "a group",
    start: () => {
      const { api, support } = warehouse();
      return { api, path: `/admin/groups/${support.id}` };
    },
    read: /^\/api\/v1\/groups$/,
    noAccess: { name: "You don't have access to groups", level: 1 },
    failed: { name: "Novi could not load this group", level: 1 },
  },
  {
    page: "a person",
    start: aPerson,
    read: /^\/api\/v1\/users\/[^/]+$/,
    noAccess: { name: "You don't have access to people", level: 1 },
    failed: { name: "Novi could not load this person", level: 1 },
    missing: { name: "This person does not exist", level: 1 },
  },
  {
    page: "a person's groups",
    start: aPerson,
    read: /^\/api\/v1\/groups$/,
    noAccess: { name: "You don't have access to people", level: 1 },
    failed: { name: "Novi could not load this person", level: 1 },
  },
  {
    page: "permissions on data",
    start: people("/admin/permissions"),
    read: /^\/api\/v1\/datasources$/,
    noAccess: { name: "You don't have access to permissions", level: 2 },
    failed: { name: "Novi could not load the data sources", level: 2 },
  },
  {
    page: "permissions on collections",
    start: people("/admin/permissions/collections"),
    read: /^\/api\/v1\/permissions\/content$/,
    noAccess: { name: "You don't have access to permissions", level: 2 },
    failed: { name: "Novi could not load the permissions on collections", level: 2 },
  },
  {
    page: "one person's permissions",
    start: people("/admin/permissions/access"),
    read: /^\/api\/v1\/datasources$/,
    noAccess: { name: "You don't have access to permissions", level: 2 },
    failed: { name: "Novi could not load the data sources", level: 2 },
  },
  {
    page: "the data model",
    start: () => ({ api: new FakeNovi(), path: "/admin/data-model" }),
    read: /^\/api\/v1\/datasources$/,
    noAccess: { name: "You don't have access to data sources", level: 1 },
    failed: { name: "Novi could not load the data sources", level: 2 },
  },
  {
    page: "a data source's tables",
    start: dataSource,
    read: /^\/api\/v1\/datasources\/[^/]+$/,
    noAccess: { name: "You don't have access to data sources", level: 1 },
    failed: { name: "Novi could not load this data source's tables", level: 1 },
    missing: { name: "This data source does not exist", level: 1 },
  },
  {
    page: "a new data source",
    start: () => ({ api: new FakeNovi(), path: "/admin/datasources/new" }),
    read: /^\/api\/v1\/engines$/,
    noAccess: { name: "You don't have access to data sources", level: 1 },
    failed: { name: "Novi could not load the kinds of database it connects to", level: 2 },
  },
  {
    page: "sign-in",
    start: signIn(() => "/admin/sign-in"),
    read: /^\/api\/v1\/sign-in-providers$/,
    noAccess: { name: "You don't have access to sign-in", level: 1 },
    failed: { name: "Novi could not load the sign-in providers", level: 2 },
  },
  {
    page: "whether single sign-on is required",
    start: signIn(() => "/admin/sign-in"),
    read: /^\/api\/v1\/sign-in-settings$/,
    noAccess: { name: "You don't have access to sign-in", level: 1 },
    failed: { name: "Novi could not load the sign-in providers", level: 2 },
  },
  {
    page: "a new sign-in provider",
    start: signIn(() => "/admin/sign-in/new"),
    read: /^\/api\/v1\/sign-in-provider-kinds$/,
    noAccess: { name: "You don't have access to sign-in", level: 2 },
    failed: { name: "Novi could not load the kinds of provider", level: 2 },
  },
  {
    page: "a new sign-in provider's groups",
    start: signIn(() => "/admin/sign-in/new"),
    read: /^\/api\/v1\/groups$/,
    noAccess: { name: "You don't have access to sign-in", level: 2 },
    failed: { name: "Novi could not load the kinds of provider", level: 2 },
  },
  {
    page: "a sign-in provider",
    start: signIn((id) => `/admin/sign-in/${id}`),
    read: /^\/api\/v1\/sign-in-providers\/[^/]+$/,
    noAccess: { name: "You don't have access to sign-in", level: 1 },
    failed: { name: "Novi could not load this provider", level: 1 },
    missing: { name: "This provider does not exist", level: 1 },
  },
];

/** Opens a page whose read answers `answer` until the test lets it through. */
function openRefusing({ start, read }: Page, answer: Answer) {
  const { api, path } = start();
  const refusing = { now: true, asked: 0 };
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://novi.test");
    if ((init?.method ?? "GET") !== "GET" || !read.test(pathname)) return api.fetch(input, init);
    refusing.asked++;
    return refusing.now
      ? Response.json(answer.body, { status: answer.status })
      : api.fetch(input, init);
  });
  openApp(path, { fetch } as Opened["api"]);
  return refusing;
}

const named = (page: Page) => [page.page, page] as const;

describe("what a page cannot read", () => {
  it.each(PAGES.map(named))(
    "says %s is not theirs to see, with nothing to retry",
    async (_, page) => {
      openRefusing(page, refuse(403, "forbidden", "Only administrators can do this."));
      expect(await screen.findByRole("heading", page.noAccess)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    },
  );

  it.each(PAGES.map(named))(
    "says %s could not be loaded, and why, and reads it again",
    async (_, page) => {
      const user = userEvent.setup();
      const read = openRefusing(page, refuse(500, "internal", "The disk is full."));
      const heading = await screen.findByRole("heading", page.failed);
      const alert = heading.closest<HTMLElement>("[role=alert]");
      if (!alert) throw new Error("The failure is not announced.");
      expect(within(alert).getByText("The disk is full.")).toBeTruthy();

      const before = read.asked;
      await user.click(within(alert).getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(read.asked).toBe(before + 1));
      expect(await screen.findByRole("heading", page.failed)).toBeTruthy();

      read.now = false;
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("heading", page.failed)).toBeNull());
    },
  );

  it.each(
    PAGES.flatMap((page) => (page.missing ? [[page.page, page, page.missing] as const] : [])),
  )("says %s does not exist, with nothing to retry", async (_, page, missing) => {
    openRefusing(page, refuse(404, "not-found", "There is no such thing."));
    expect(await screen.findByRole("heading", missing)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
