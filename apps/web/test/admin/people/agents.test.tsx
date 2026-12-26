import { DEFAULT_AGENT_SETTINGS } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";

/**
 * The settings for agents as a form: what it sends, and how it holds a
 * draft when answers come late, are refused, or meet someone else's save.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

type User = ReturnType<typeof userEvent.setup>;

const SETTINGS = /^\/api\/v1\/agents\/settings$/;
const sent = (api: FakePeopleNovi) => api.callsTo("PUT", SETTINGS).map((call) => call.body);
const connect = () => screen.getByRole("switch", { name: "Agents may connect" });
const save = () => screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
const number = (name: string) => screen.getByRole("spinbutton", { name }) as HTMLInputElement;

/** Reads everything again, as the page does in the background, and lets the screen take the answers. */
async function readAgain(queryClient: QueryClient) {
  await act(() => queryClient.invalidateQueries());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
}

async function open(api: FakePeopleNovi) {
  const app = openApp("/admin/agents", api);
  await screen.findByRole("switch", { name: "Agents may connect" });
  return app;
}

/** Shows rows in answers, and writes how many. */
async function rowsPerAnswer(user: User, rows: string) {
  await user.click(screen.getByRole("radio", { name: "Rows too" }));
  await user.clear(number("Rows per answer"));
  await user.type(number("Rows per answer"), rows);
}

describe("the settings for agents", () => {
  it("saves every setting, with the revision it read, and says so", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    await open(api);
    expect(save().disabled).toBe(true);
    await user.click(connect());
    await rowsPerAnswer(user, "250");
    await user.click(screen.getByText("Advanced options"));
    const token = screen.getByRole("group", { name: "Each token, per day" });
    const data = within(token).getByRole("spinbutton", { name: "Data returned (MB)" });
    await user.clear(data);
    await user.type(data, "5");
    await user.click(save());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(sent(api)).toEqual([
      {
        revision: 0,
        settings: {
          ...DEFAULT_AGENT_SETTINGS,
          enabled: true,
          results: "rows",
          rowsPerCall: 250,
          tokenBudget: { ...DEFAULT_AGENT_SETTINGS.tokenBudget, bytes: 5_000_000 },
        },
      },
    ]);
    await waitFor(() => expect(save().disabled).toBe(true));
  });

  it("sends nothing while a number is missing or a token would outlast the longest", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    await open(api);
    await rowsPerAnswer(user, "250");
    await user.clear(number("Rows per answer"));
    await user.click(save());
    expect(screen.getByText("A number is needed.")).toBeTruthy();
    await user.type(number("Rows per answer"), "10");
    await user.click(screen.getByText("Advanced options"));
    await user.clear(number("Tokens last (days)"));
    await user.type(number("Tokens last (days)"), "365");
    await user.click(save());
    expect(screen.getByText("No longer than the longest.")).toBeTruthy();
    expect(sent(api)).toEqual([]);
  });

  it("shows the server's refusal and keeps what was typed, to save it again", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    await open(api);
    await rowsPerAnswer(user, "250");
    api.interrupts.push({
      method: "PUT",
      path: SETTINGS,
      answer: () => refuse(503, "unavailable", "The database is busy. Try again."),
    });
    await user.click(save());
    expect(await screen.findByText("The database is busy. Try again.")).toBeTruthy();
    expect(number("Rows per answer").value).toBe("250");
    await user.click(save());
    await waitFor(() => expect(api.agents.settings.rowsPerCall).toBe(250));
    expect(screen.queryByText("The database is busy. Try again.")).toBeNull();
  });

  it("follows a new read without changes, and meets the conflict with them", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const { queryClient } = await open(api);
    api.changeAgents({ enabled: true });
    await readAgain(queryClient);
    await waitFor(() => expect((connect() as HTMLInputElement).checked).toBe(true));

    await rowsPerAnswer(user, "250");
    api.changeAgents({ tokenMaxDays: 60 });
    await readAgain(queryClient);
    await user.click(save());
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed the settings",
    });
    expect(api.callsTo("PUT", SETTINGS).at(-1)?.body?.revision).toBe(1);
    expect(api.agents).toMatchObject({ revision: 2, settings: { rowsPerCall: 100 } });
    await user.click(within(conflict).getByRole("button", { name: "Discard my changes" }));
    expect((screen.getByRole("radio", { name: "Rows too" }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect(save().disabled).toBe(true);
    await user.click(screen.getByText("Advanced options"));
    expect(number("At most (days)").value).toBe("60");
  });

  it("keeps what was changed here after a conflict, and saves it over the newer revision", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    await open(api);
    await rowsPerAnswer(user, "250");
    api.changeAgents({ rowsPerCall: 40 });
    await user.click(save());
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else changed the settings",
    });
    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(number("Rows per answer").value).toBe("250");
    await user.click(save());
    await waitFor(() => expect(api.agents.revision).toBe(2));
    expect(api.callsTo("PUT", SETTINGS).at(-1)?.body?.revision).toBe(1);
    expect(api.agents.settings).toMatchObject({ results: "rows", rowsPerCall: 250 });
  });

  it("sends one save for two presses, and keeps a change made meanwhile as a change", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const saves = api.hold("PUT", SETTINGS);
    await open(api);
    await rowsPerAnswer(user, "250");
    await user.click(save());
    await waitFor(() => expect(saves.count()).toBe(1));
    await user.type(number("Rows per answer"), "{Enter}");
    await user.click(connect());
    act(() => saves.end());
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(sent(api)).toHaveLength(1);
    expect(api.agents.settings.enabled).toBe(false);
    expect((connect() as HTMLInputElement).checked).toBe(true);
    expect(save().disabled).toBe(false);
  });

  it("asks before leaving while saving, and says how it ended where the person went", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const saves = api.hold("PUT", SETTINGS);
    await open(api);
    await user.click(connect());
    await user.click(save());
    await waitFor(() => expect(saves.count()).toBe(1));
    const [people] = screen.getAllByRole("link", { name: "People" });
    if (!people) throw new Error("No link to People");
    await user.click(people);
    const leave = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    expect(within(leave).getByText(/^The save you sent may still finish\./)).toBeTruthy();
    await user.click(within(leave).getByRole("button", { name: "Cancel" }));
    expect((connect() as HTMLInputElement).checked).toBe(true);
    await user.click(people);
    await user.click(
      within(await screen.findByRole("alertdialog", { name: "Leave while saving?" })).getByRole(
        "button",
        { name: "Leave" },
      ),
    );
    expect(await screen.findByRole("heading", { name: "People", level: 1 })).toBeTruthy();
    act(() => saves.end());
    expect(await screen.findByText("Saved the settings for agents")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "People", level: 1 })).toBeTruthy();
  });

  it("says who can help to someone who may not change them", async () => {
    const api = new FakePeopleNovi();
    api.interrupts.push({
      method: "GET",
      path: SETTINGS,
      answer: () => refuse(403, "forbidden", "Only administrators can do this."),
    });
    openApp("/admin/agents", api);
    expect(
      await screen.findByRole("heading", { name: "You don't have access to agents" }),
    ).toBeTruthy();
  });
});
