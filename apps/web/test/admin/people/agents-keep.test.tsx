import { type AgentSettings, DEFAULT_AGENT_SETTINGS } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ok, refuse, Wire } from "../../wire.ts";
import { openApp } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";

/**
 * Two administrators change the settings for agents at once: the second to
 * save keeps their changes on top of the first's, and takes none of the
 * first's back.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Novi with the settings for agents, which refuses a save over a newer revision, as the server does. */
function agentsNovi() {
  const people = new FakePeopleNovi();
  const held: { settings: AgentSettings; revision: number } = {
    settings: DEFAULT_AGENT_SETTINGS,
    revision: 0,
  };
  /** A save, from this page or by someone else. */
  const change = (changes: Partial<AgentSettings>) => {
    held.settings = { ...held.settings, ...changes };
    held.revision++;
  };
  const wire = new Wire(({ method, path, body }) => {
    if (path === "/api/v1/agents/tokens") return ok({ tokens: [], nextCursor: null });
    if (path !== "/api/v1/agents/settings") return refuse(404, "not-found", `No ${path}.`);
    if (method === "PUT") {
      if (body?.revision !== held.revision) {
        return refuse(409, "conflict", "Someone changed the settings while you were editing.");
      }
      change(body.settings as AgentSettings);
    }
    return ok({ ...held, signingIn: false });
  });
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input), "http://novi.test");
    return (pathname.startsWith("/api/v1/agents/") ? wire : people).fetch(input, init);
  });
  return { fetch, held, change };
}

type User = ReturnType<typeof userEvent.setup>;

/** Opens the settings with their advanced options shown. */
async function open(user: User) {
  const api = agentsNovi();
  openApp("/admin/agents", api);
  await user.click(await screen.findByText("Advanced options"));
  return api;
}

/** Writes a number of the group named, in place of the one there. */
async function write(user: User, group: string, name: string, value: string) {
  const field = within(screen.getByRole("group", { name: group })).getByRole("spinbutton", {
    name,
  });
  await user.clear(field);
  await user.type(field, value);
}

/** Saves over someone else's save, keeps the changes on top of theirs, and saves them. */
async function keepMine(user: User, api: ReturnType<typeof agentsNovi>) {
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  const conflict = await screen.findByRole("dialog", {
    name: "Someone else changed the settings",
  });
  await user.click(
    within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.held.revision).toBe(2));
}

it("keeps my changes on top of theirs, and theirs where I changed nothing", async () => {
  const user = userEvent.setup();
  const api = await open(user);
  await user.click(screen.getByRole("switch", { name: "Agents may connect" }));
  api.change({ tokenMaxDays: 60 });
  await keepMine(user, api);
  expect(api.held.settings).toEqual({
    ...DEFAULT_AGENT_SETTINGS,
    enabled: true,
    tokenMaxDays: 60,
  });
});

it("keeps each number of a budget, and each limit on requests, by itself", async () => {
  const user = userEvent.setup();
  const api = await open(user);
  await write(user, "Each token, per day", "Rows", "500");
  await write(user, "Requests a minute", "Each token", "50");
  api.change({
    tokenBudget: { ...DEFAULT_AGENT_SETTINGS.tokenBudget, calls: 10, rows: 7 },
    personBudget: { ...DEFAULT_AGENT_SETTINGS.personBudget, calls: 20 },
    requestsPerMinute: { ...DEFAULT_AGENT_SETTINGS.requestsPerMinute, person: 70 },
  });
  await keepMine(user, api);
  expect(api.held.settings).toEqual({
    ...DEFAULT_AGENT_SETTINGS,
    // The rows both changed are mine; the calls only they changed are theirs.
    tokenBudget: { ...DEFAULT_AGENT_SETTINGS.tokenBudget, calls: 10, rows: 500 },
    personBudget: { ...DEFAULT_AGENT_SETTINGS.personBudget, calls: 20 },
    requestsPerMinute: { token: 50, person: 70 },
  });
});
