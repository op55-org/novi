import {
  type AccessToken,
  type AgentSettings,
  agentAdminRoutes,
  agentAppAdminRoutes,
  DEFAULT_AGENT_SETTINGS,
  MAX_REGISTERED_APPS,
  type RegisteredApp,
} from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Answer, ok, openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi, ME_ID } from "./fake.ts";

/**
 * Admin, Agents, for apps: which may connect, those registered by hand
 * (whose secret is shown once), and everyone's connected apps beside their
 * tokens, each ended there.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = "2026-12-05T10:00:00.000Z";

const BO = { id: ME_ID, name: "Bo Berg" };

let counter = 0;
const newId = () => {
  counter++;
  return `01a24000-0000-7000-8000-${String(70_000 + counter).padStart(12, "0")}`;
};

/**
 * The agents' administration in memory, as strict as the server's: a stale
 * revision, a full list, how many people have an app connected now, and
 * only an app's own connections ended with it.
 */
class FakeAgentsNovi extends FakePeopleNovi {
  agentSettings: AgentSettings = { ...DEFAULT_AGENT_SETTINGS, enabled: true };
  agentRevision = 0;
  signingIn = true;
  tokens: AccessToken[] = [];
  apps: Omit<RegisteredApp, "people">[] = [];
  /** The registered app that holds a token, by the token's id. */
  private holders = new Map<string, string>();

  addApp(name: string): Omit<RegisteredApp, "people"> {
    const app = {
      id: newId(),
      name,
      addresses: ["https://bot.example.com/callback"],
      secret: false,
      createdAt: NOW,
    };
    this.apps.push(app);
    return app;
  }

  /** Connects a registered app for `owner`. */
  connect(app: Omit<RegisteredApp, "people">, owner = BO): AccessToken {
    const token = this.addToken(
      app.name,
      { kind: "registered", address: null, sentTo: "bot.example.com" },
      owner,
    );
    this.holders.set(token.id, app.id);
    return token;
  }

  /** The app as the server describes it: with how many people have it connected now. */
  private described(app: Omit<RegisteredApp, "people">): RegisteredApp {
    const live = this.tokens.filter(
      (each) => this.holders.get(each.id) === app.id && !each.revokedAt && each.expiresAt > NOW,
    );
    return { ...app, people: new Set(live.map((each) => each.owner?.id)).size };
  }

  addToken(name: string, app: AccessToken["app"], owner = BO): AccessToken {
    const token: AccessToken = {
      id: newId(),
      name,
      app,
      scopes: ["content:read"],
      dataSources: null,
      collections: null,
      createdAt: NOW,
      expiresAt: "2099-01-01T00:00:00.000Z",
      lastUsedAt: null,
      lastClient: null,
      revokedAt: null,
      owner,
    };
    this.tokens.push(token);
    return token;
  }

  protected override answer(
    method: string,
    path: string,
    body: Record<string, unknown>,
    query?: URLSearchParams,
  ): Answer {
    const route = `${method} ${path}`;
    if (route === "GET /api/v1/agents/settings") return ok(this.settingsRead());
    if (route === "PUT /api/v1/agents/settings") {
      const sent = agentAdminRoutes.updateSettings.body?.parse(body);
      if (!sent || sent.revision !== this.agentRevision) {
        return refuse(409, "conflict", "Someone changed the settings for agents.");
      }
      this.agentSettings = sent.settings;
      this.agentRevision++;
      return ok(this.settingsRead());
    }
    if (route === "GET /api/v1/agents/tokens") {
      return ok({ tokens: this.tokens.filter((each) => !each.revokedAt), nextCursor: null });
    }
    const revoke = /^\/api\/v1\/agents\/tokens\/([^/]+)\/revoke$/.exec(path);
    if (method === "POST" && revoke) {
      const token = this.tokens.find((each) => each.id === revoke[1]);
      if (!token) return refuse(404, "not-found", "There is no such token.");
      token.revokedAt ??= NOW;
      return ok(token);
    }
    if (route === "GET /api/v1/agents/apps") {
      return ok({ apps: this.apps.map((app) => this.described(app)) });
    }
    if (route === "POST /api/v1/agents/apps") {
      const sent = agentAppAdminRoutes.create.body?.parse(body);
      if (!sent) return refuse(400, "invalid-request", "The request is not valid.");
      if (this.apps.length >= MAX_REGISTERED_APPS) {
        return refuse(409, "conflict", "There are too many registered apps already.");
      }
      const app = { ...sent, id: newId(), createdAt: NOW };
      this.apps.push(app);
      return ok({ app: this.described(app), secret: sent.secret ? "the-one-secret" : null });
    }
    const remove = /^\/api\/v1\/agents\/apps\/([^/]+)$/.exec(path);
    if (method === "DELETE" && remove) {
      if (!this.apps.some((each) => each.id === remove[1])) {
        return refuse(404, "not-found", "There is no such app.");
      }
      this.apps = this.apps.filter((each) => each.id !== remove[1]);
      this.tokens = this.tokens.filter((each) => this.holders.get(each.id) !== remove[1]);
      return ok({ ok: true });
    }
    return super.answer(method, path, body, query);
  }

  private settingsRead() {
    return {
      settings: this.agentSettings,
      revision: this.agentRevision,
      signingIn: this.signingIn,
    };
  }
}

const claude = {
  kind: "document" as const,
  address: "https://claude.example/client.json",
  sentTo: "claude.example",
};

describe("which apps may connect", () => {
  it("turns off apps that register themselves, and nothing else of the settings", async () => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    openApp("/admin/agents", api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const ways = screen.getByRole("group", { name: "Apps that may connect" });
    const documents = within(ways).getByRole("checkbox", { name: "Known by a web address" });
    const registration = within(ways).getByRole("checkbox", { name: "That register themselves" });
    expect((documents as HTMLInputElement).checked).toBe(true);
    await user.click(registration);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(api.agentSettings).toEqual({
      ...DEFAULT_AGENT_SETTINGS,
      enabled: true,
      apps: { documents: true, registration: false },
    });
  });

  it("offers none of it where apps cannot connect by signing in", async () => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    api.signingIn = false;
    openApp("/admin/agents", api);
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    expect(screen.queryByRole("group", { name: "Apps that may connect" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Register an app" })).toBeNull();
    expect(api.callsTo("GET", /\/agents\/apps$/)).toHaveLength(0);
  });
});

describe("registering an app by hand", () => {
  async function dialogOpen(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: "Register an app" }));
    return screen.findByRole("dialog", { name: "Register an app" });
  }

  it("shows its client ID, and its secret once", async () => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    const { container } = openApp("/admin/agents", api);
    const dialog = await dialogOpen(user);
    await user.type(within(dialog).getByLabelText("Name"), "Reports bot");
    await user.type(
      within(dialog).getByLabelText("Sends people back to"),
      "https://bot.example.com/callback\nhttp://127.0.0.1/callback",
    );
    await user.click(within(dialog).getByRole("checkbox", { name: "It can keep a secret" }));
    await user.click(within(dialog).getByRole("button", { name: "Register" }));
    const made = await screen.findByRole("dialog", { name: "Reports bot" });
    const app = api.apps[0];
    expect(app?.addresses).toEqual([
      "https://bot.example.com/callback",
      "http://127.0.0.1/callback",
    ]);
    expect((within(made).getByLabelText("Client ID") as HTMLInputElement).value).toBe(app?.id);
    expect((within(made).getByLabelText("Secret") as HTMLInputElement).value).toBe(
      "the-one-secret",
    );
    await user.click(within(made).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain("the-one-secret");
    const row = (await within(container).findByText("Reports bot")).closest("li");
    expect(row?.textContent).toContain(app?.id);
    expect(row?.textContent).toContain("Has a secret");
    expect(row?.textContent).toContain("Connected by 0 people");
  });

  it.each([
    ["nothing", "", "An address is needed."],
    [
      "an address of the app's own scheme",
      "cursor://callback",
      /^cursor:\/\/callback: An address starts with https:/,
    ],
    [
      "plain http elsewhere",
      "http://bot.example.com/callback",
      /^http:\/\/bot\.example\.com\/callback: An address starts with https:/,
    ],
    ["a fragment", "https://bot.example.com/#a", /holds no fragment/],
  ])("refuses %s as where it sends people, before anything is sent", async (_, text, said) => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    openApp("/admin/agents", api);
    const dialog = await dialogOpen(user);
    await user.type(within(dialog).getByLabelText("Name"), "Bot");
    if (text !== "") {
      await user.type(within(dialog).getByLabelText("Sends people back to"), text);
    }
    await user.click(within(dialog).getByRole("button", { name: "Register" }));
    expect(within(dialog).getByText(said)).toBeTruthy();
    expect(api.callsTo("POST", /\/agents\/apps$/)).toHaveLength(0);
  });

  it("removes one after asking, saying it disconnects whoever connected it", async () => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    api.connect(api.addApp("Reports bot"));
    openApp("/admin/agents", api);
    expect(await screen.findByText(/Connected by 1 person/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove “Reports bot”?" });
    expect(
      within(dialog).getByText("Everyone who connected it is disconnected at once."),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("No tokens or apps.")).toBeTruthy();
    expect(screen.queryByText("Reports bot")).toBeNull();
  });
});

describe("everyone's tokens and apps", () => {
  it("disconnects a registered app, which is then counted as connected by one person fewer", async () => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    const [reports, planning] = [api.addApp("Reports bot"), api.addApp("Planning")];
    api.connect(reports);
    api.connect(planning);
    api.connect(planning, { id: newId(), name: "Cy Coe" });
    openApp("/admin/agents", api);
    const apps = await screen.findByRole("region", { name: "Registered apps" });
    const saying = async (name: string) =>
      (await within(apps).findByText(name)).closest("li")?.textContent;
    expect(await saying("Reports bot")).toContain("Connected by 1 person");
    expect(await saying("Planning")).toContain("Connected by 2 people");

    const row = (await screen.findByText("Reports bot, Bo Berg’s")).closest("li");
    if (!row) throw new Error("No row.");
    await user.click(within(row).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect “Reports bot”?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(screen.queryByText("Reports bot, Bo Berg’s")).toBeNull());
    await waitFor(async () =>
      expect(await saying("Reports bot")).toContain("Connected by 0 people"),
    );
    expect(await saying("Planning")).toContain("Connected by 2 people");
    expect(screen.getByText("Planning, Cy Coe’s")).toBeTruthy();
  });

  it("tells an app from a token, by its host, and disconnects it", async () => {
    const user = userEvent.setup();
    const api = new FakeAgentsNovi();
    api.addToken("Script", null);
    const app = api.addToken("Claude", claude);
    openApp("/admin/agents", api);
    const row = (await screen.findByText("Claude, Bo Berg’s")).closest("li");
    if (!row) throw new Error("No row.");
    expect(row.textContent).toContain("claude.example");
    const script = (await screen.findByText("Script, Bo Berg’s")).closest("li");
    expect(script && within(script).getByRole("button", { name: "Revoke" })).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect “Claude”?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(screen.queryByText("Claude, Bo Berg’s")).toBeNull());
    expect(app.revokedAt).toBe(NOW);
    expect(screen.getByText("Script, Bo Berg’s")).toBeTruthy();
  });
});
