import { type ActivityEvent, ADMIN_GROUP_ID, AUDIT_ACTIONS, type Json } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kindLabel, sentenceOf } from "../../../src/features/admin/activity/sentences.ts";
import { openApp } from "../harness.tsx";
import { FakePeopleNovi, ME_ID } from "./fake.ts";

/**
 * Activity: every kind the server writes has its sentence and its name in
 * the filter; the events come newest first, in parts, for one person or one
 * kind; names are written with their hidden characters marked; and someone
 * the server does not let read it is told so.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

let counter = 0;
/** An event of `action`, `minutesAgo` before the fake's now, naming what it is given. */
function event(
  action: string,
  minutesAgo: number,
  named: Partial<Pick<ActivityEvent, "actor" | "entity" | "person" | "provider" | "details">> = {},
): ActivityEvent {
  counter++;
  return {
    id: `01a24000-0000-7000-8000-${String(9000 + counter).padStart(12, "0")}`,
    at: new Date(Date.parse("2026-12-05T10:00:00.000Z") - minutesAgo * 60_000).toISOString(),
    action,
    actor: { id: ME_ID, name: "Ana Novak" },
    entityType: action.split(".")[0] ?? "",
    entity: null,
    person: null,
    provider: null,
    agent: null,
    details: {},
    ...named,
  };
}

describe("the sentences", () => {
  it("has one for every kind the server writes, and a name for it in the filter", () => {
    const missing = AUDIT_ACTIONS.filter((action) => {
      const said = sentenceOf(
        event(action, 0, { entity: { id: "x", name: "Thing" }, person: { id: "y", name: "Bo" } }),
      );
      return said === action || said.trim() === "" || kindLabel(action).trim() === "";
    });
    expect(missing).toEqual([]);
  });

  it("names an agent's tool by its title, and one no longer registered by its name", () => {
    const call = (tool: string, toolTitle: string | null) => ({
      ...event("agent.call", 0, { details: { outcome: "ok" } }),
      agent: { client: "Desk agent", tool, toolTitle },
    });
    expect(sentenceOf(call("draft_question", "Draft a question"))).toBe(
      "Ana Novak’s agent used “Draft a question”",
    );
    expect(sentenceOf(call("retired", null))).toBe("Ana Novak’s agent used retired");
  });

  it("says what a person's answer to a taken session did to their tokens, and a number kept only when there is one", () => {
    const me = { id: ME_ID, name: "Ana Novak" };
    const said = (action: string, tokensRevoked: number, tokensLeft?: number) =>
      sentenceOf(
        event(action, 0, {
          entity: me,
          details: tokensLeft === undefined ? { tokensRevoked } : { tokensRevoked, tokensLeft },
        }),
      );
    expect(said("user.change-password", 2, 0)).toBe(
      "Ana Novak changed their password and revoked their tokens",
    );
    expect(said("user.change-password", 0, 1)).toBe(
      "Ana Novak changed their password and kept 1 token",
    );
    expect(said("user.change-password", 0, 0)).toBe("Ana Novak changed their password");
    expect(said("user.sign-out-everywhere", 0, 3)).toBe(
      "Ana Novak signed out everywhere and kept 3 tokens",
    );
    expect(said("user.reset-password", 0, 2)).toBe(
      "Ana Novak set a new password with a reset link and kept 2 tokens",
    );
    expect(said("user.recover", 0, 1)).toBe(
      "Ana Novak set a password with a recovery link and kept 1 token",
    );
    // An event recorded before the number left was: as it was said then.
    expect(said("user.reset-password", 0)).toBe("Ana Novak set a new password with a reset link");
  });

  it("says what became of a report as it was recorded, never a count nobody made", () => {
    const entity = { id: "x", name: "Sales" };
    const said = (details: ActivityEvent["details"]) =>
      sentenceOf(event("subscription.send", 0, { entity, details }));
    const grown = "Not sent. This report has more than 100 recipients. Choose a smaller group.";
    expect(said({ result: grown, recipients: null, delivered: 0, tooMany: true })).toBe(
      `Ana Novak · Sales · ${grown}`,
    );
    const skipped = "Skipped because the previous sending was still running.";
    expect(said({ result: skipped, recipients: 0, delivered: 0 })).toBe(
      `Ana Novak · Sales · ${skipped}`,
    );
    expect(said({ result: "1 of 2 sent. 1 stopped receiving.", recipients: 2, delivered: 1 })).toBe(
      "Ana Novak · Sales · 1 of 2 sent. 1 stopped receiving.",
    );
    // Everyone got it, which is recorded in one word beside the counts.
    expect(said({ result: "Sent", recipients: 3, delivered: 3 })).toBe(
      "Ana Novak · Sales · 3 of 3 sent.",
    );
    expect(said({ result: "Sent" })).toBe("Ana Novak · Sales · Sent");
    // A note recorded after the word keeps its place after the counts.
    const note = "A question could not run. Open it in Novi and check its data source.";
    expect(said({ result: `Sent ${note}`, recipients: 3, delivered: 3 })).toBe(
      `Ana Novak · Sales · 3 of 3 sent. ${note}`,
    );
    expect(said({ result: `3 of 3 sent. ${note}`, recipients: 3, delivered: 3 })).toBe(
      `Ana Novak · Sales · 3 of 3 sent. ${note}`,
    );
    const uncounted: ActivityEvent["details"][] = [{}, { recipients: 3 }, { delivered: 3 }];
    for (const counts of uncounted)
      expect(said({ ...counts, result: `Sent ${note}` })).toBe(`Ana Novak · Sales · Sent ${note}`);
  });

  it("says what a change of the settings changed, from what to what, and a secret one only as changed", () => {
    const actor = { id: ME_ID, name: "Ana Novak" };
    const said = (changed: Json) =>
      sentenceOf(event("settings.update", 0, { actor, details: { changed } }));
    expect(said([{ setting: "auditKeptDays", from: 730, to: 30 }])).toBe(
      "Ana Novak changed the settings (Audit trail kept: 730 days to 30 days)",
    );
    expect(
      said([
        { setting: "siteName", from: "Novi", to: "Acme‮" },
        { setting: "reportTimeZone", from: "UTC", to: "America/New_York" },
        { setting: "weekStart", from: 1, to: 0 },
        { setting: "runsKeptDays", from: 1, to: null },
      ]),
    ).toBe(
      "Ana Novak changed the settings (Site name: “Novi” to “Acme�”; Time zone: UTC to America/New York; Weeks start on: Monday to Sunday; Runs kept: 1 day to everything)",
    );
    expect(
      said([
        { setting: "largeTableRows", from: 10_000_000, to: null },
        {
          setting: "largeTablePeriod",
          from: { amount: 30, unit: "day" },
          to: { amount: 1, unit: "quarter" },
        },
      ]),
    ).toBe(
      "Ana Novak changed the settings (Rows of a large table: 10,000,000 to no table is large; A large table opens on: the previous 30 days and today to the previous quarter and this quarter)",
    );
    const map = {
      version: 1,
      tiles: "https://tiles.example/{z}/{x}/{y}",
      attribution: { text: "Tiles", url: "https://example.org" },
    };
    expect(said([{ setting: "baseMap", from: map, to: { ...map, maxZoom: 18 } }])).toBe(
      "Ana Novak changed the settings (Street map: changed)",
    );
    expect(said([{ setting: "siteName", secret: true }])).toBe(
      "Ana Novak changed the settings (Site name: changed)",
    );
    // Recorded before the values were, or naming what this page does not know: as it was said then.
    expect(said(["runsKeptDays", "auditKeptDays"])).toBe("Ana Novak changed the settings");
    expect(said([{ setting: "theme", from: "light", to: "dark" }])).toBe(
      "Ana Novak changed the settings",
    );
    expect(said([{ setting: "weekStart", from: 1, to: "Sunday" }])).toBe(
      "Ana Novak changed the settings",
    );
    expect(said([])).toBe("Ana Novak changed the settings");
  });

  it("names what was deleted for good as it was, with what it went with, and nobody who was removed", () => {
    const gone = (action: string, details: Record<string, Json>) =>
      sentenceOf(
        event(action, 0, {
          entity: { id: "x", name: typeof details.name === "string" ? details.name : null },
          details,
        }),
      );
    expect(gone("question.delete", { name: "Weekly totals" })).toBe(
      "Ana Novak deleted the question Weekly totals for good",
    );
    expect(gone("dashboard.delete", { name: "Board", with: "Old reports" })).toBe(
      "Ana Novak deleted the dashboard Board for good, with Old reports",
    );
    expect(gone("collection.delete", { name: "Old reports" })).toBe(
      "Ana Novak deleted the collection Old reports for good",
    );
    // The trash emptied itself: Novi did it.
    expect(
      sentenceOf(
        event("question.delete", 0, {
          actor: null,
          entity: { id: "x", name: "Old" },
          details: { name: "Old" },
        }),
      ),
    ).toBe("Novi deleted the question Old for good");
    expect(gone("user.remove", { items: "moved" })).toBe(
      "Ana Novak removed a person for good and moved their own items",
    );
    expect(gone("user.remove", { items: "deleted" })).toBe("Ana Novak removed a person for good");
  });

  it("says what a change of the agents' settings changed, a budget a part at a time", () => {
    const actor = { id: ME_ID, name: "Ana Novak" };
    const said = (changed: Json) =>
      sentenceOf(event("agents.settings", 0, { actor, details: { changed } }));
    const budget = { calls: 1000, statements: 200, rows: 20000, bytes: 20000000, bytesRead: null };
    expect(
      said([
        { setting: "enabled", from: false, to: true },
        { setting: "results", from: "metadata", to: "rows" },
        { setting: "rowsPerCall", from: 100, to: 2000 },
        {
          setting: "tokenBudget",
          from: budget,
          to: { ...budget, statements: 300, bytes: 5000000, bytesRead: 1000000000 },
        },
        {
          setting: "requestsPerMinute",
          from: { token: 60, person: 120 },
          to: { token: 30, person: 120 },
        },
        { setting: "tokenMaxDays", from: 90, to: 1 },
      ]),
    ).toBe(
      "Ana Novak changed the settings for agents (Agents may connect: no to yes; What agents may read: Names and structure to Rows too; Rows per answer: 100 to 2,000; Each token, per day, Queries: 200 to 300; Each token, per day, Data returned: 20 MB to 5 MB; Each token, per day, Data read: no limit to 1,000 MB; Requests a minute, Each token: 60 to 30; Tokens last at most: 90 days to 1 day)",
    );
    expect(said([{ setting: "rowsPerCall", secret: true }])).toBe(
      "Ana Novak changed the settings for agents (Rows per answer: changed)",
    );
    // Recorded before the values were, or not as this page knows them: as it was said then.
    expect(
      sentenceOf(
        event("agents.settings", 0, { actor, details: { enabled: true, results: "rows" } }),
      ),
    ).toBe("Ana Novak changed the settings for agents");
    expect(said([{ setting: "tokenBudget", from: budget, to: 3 }])).toBe(
      "Ana Novak changed the settings for agents",
    );
    expect(said([{ setting: "siteName", from: "Novi", to: "Acme" }])).toBe(
      "Ana Novak changed the settings for agents",
    );
  });

  it("tells an app connected and disconnected from a token made and revoked, and says when Novi ended it", () => {
    const entity = { id: "t", name: "Claude" };
    const said = (action: string, more: Parameters<typeof event>[2]) =>
      sentenceOf(event(action, 0, { entity, ...more }));
    const sentTo = "claude.example";
    expect(said("token.create", { details: { sentTo } })).toBe(
      "Ana Novak connected the app Claude, at claude.example",
    );
    expect(said("token.create", {})).toBe("Ana Novak made the token Claude");
    const ana = { id: ME_ID, name: "Ana Novak" };
    const bo = { id: "bo", name: "Bo Berg" };
    expect(said("token.revoke", { person: ana, details: { sentTo } })).toBe(
      "Ana Novak disconnected the app Claude",
    );
    expect(said("token.revoke", { person: bo, details: { sentTo } })).toBe(
      "Ana Novak disconnected Bo Berg’s app Claude",
    );
    expect(said("token.revoke", { person: ana, details: { sentTo, ended: "replaced" } })).toBe(
      "Ana Novak allowed the app Claude again, which ended the connection it had",
    );
    expect(said("token.revoke", { person: bo })).toBe("Ana Novak revoked Bo Berg’s token Claude");
    expect(
      said("token.revoke", {
        actor: null,
        person: bo,
        details: { sentTo, reused: "refresh-token" },
      }),
    ).toBe("Novi disconnected Bo Berg’s app Claude: something it was given was used twice");
    expect(
      sentenceOf(
        event("agents.settings", 0, {
          details: {
            changed: [
              {
                setting: "apps",
                from: { documents: true, registration: true },
                to: { documents: true, registration: false },
              },
            ],
          },
        }),
      ),
    ).toBe(
      "Ana Novak changed the settings for agents (Apps that may connect, That register themselves: yes to no)",
    );
  });

  it("shows a kind it has no words for by its name", () => {
    expect(sentenceOf(event("report.export", 0))).toBe("report.export");
  });

  it("writes names with what hides or reorders text marked where it was", () => {
    const said = sentenceOf(
      event("user.deactivate", 0, { entity: { id: "x", name: "Mallory ‮gnp.exe" } }),
    );
    expect(said).toBe("Ana Novak deactivated Mallory �gnp.exe");
  });
});

/** Chooses a kind in the kind filter. */
async function chooseKind(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("combobox", { name: "Kind" }));
  await user.click(await screen.findByRole("option", { name: label }));
}

describe("the Activity page", () => {
  function world() {
    const api = new FakePeopleNovi();
    const bo = api.addPerson({ name: "Bo Berg", email: "bo@example.com" }, ["Support"]);
    api.activity = [
      event("user.deactivate", 1, { entity: { id: bo.id, name: "Bo Berg" } }),
      event("session.sign-in", 5, {
        actor: { id: bo.id, name: "Bo Berg" },
        entity: { id: bo.id, name: "Bo Berg" },
      }),
      event("group.add-member", 30, {
        entity: { id: "g", name: "Support" },
        person: { id: bo.id, name: "Bo Berg" },
      }),
      event("question.create", 90, { entity: { id: "q", name: "Revenue by month" } }),
    ];
    return { api, bo };
  }

  const sentences = async () =>
    within(await screen.findByRole("list", { name: "Activity" }))
      .getAllByRole("listitem")
      .map((item) => item.querySelector(".activity__sentence")?.textContent);

  it("lists what was done, newest first, each with when", async () => {
    const { api } = world();
    openApp("/admin/activity", api);
    expect(await sentences()).toEqual([
      "Ana Novak deactivated Bo Berg",
      "Bo Berg signed in",
      "Ana Novak added Bo Berg to Support",
      "Ana Novak made the question Revenue by month",
    ]);
    const list = await screen.findByRole("list", { name: "Activity" });
    const first = within(list).getAllByRole("listitem")[0];
    expect(first?.querySelector("time")?.getAttribute("datetime")).toBe(api.activity[0]?.at);
  });

  it("shows one kind, and goes back to every kind", async () => {
    const user = userEvent.setup();
    const { api } = world();
    openApp("/admin/activity", api);
    await sentences();
    await chooseKind(user, "Signed in");
    await waitFor(async () => expect(await sentences()).toEqual(["Bo Berg signed in"]));
    await chooseKind(user, "Every kind");
    await waitFor(async () => expect(await sentences()).toHaveLength(4));
  });

  it("shows one person's, chosen by name, and everyone's again", async () => {
    const user = userEvent.setup();
    const { api, bo } = world();
    api.activity.push(event("instance.setup", 600));
    openApp("/admin/activity", api);
    await sentences();
    await user.click(screen.getByRole("button", { name: "Person: Everyone" }));
    const dialog = await screen.findByRole("dialog", { name: "Whose activity" });
    await user.click(await within(dialog).findByRole("button", { name: /Bo Berg/ }));
    await waitFor(async () =>
      expect(await sentences()).toEqual([
        "Ana Novak deactivated Bo Berg",
        "Bo Berg signed in",
        "Ana Novak added Bo Berg to Support",
      ]),
    );
    expect(bo.id).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Everyone" }));
    await waitFor(async () => expect(await sentences()).toHaveLength(5));
  });

  it("goes on a part at a time", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    api.activity = Array.from({ length: 60 }, (_, index) =>
      event("session.sign-out", index, { entity: { id: ME_ID, name: "Ana Novak" } }),
    );
    openApp("/admin/activity", api);
    await waitFor(async () => expect(await sentences()).toHaveLength(50));
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(async () => expect(await sentences()).toHaveLength(60));
  });

  it("tells someone the server does not let read it so", async () => {
    const api = new FakePeopleNovi();
    api.memberships = api.memberships.filter(
      (row) => !(row.userId === ME_ID && row.groupId === ADMIN_GROUP_ID),
    );
    openApp("/admin/activity", api);
    expect(await screen.findByText(/the activity/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Activity" })).toBeNull();
  });
});
