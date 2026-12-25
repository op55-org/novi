import { connectRoutes, datasourceRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { goAway } from "../../src/features/auth/away.ts";
import { refuse } from "../wire.ts";
import { type AppRequest, FakeBrowserNovi, newId, type Person, TICKET_MS } from "./fake.ts";
import { openTab, signIn } from "./harness.tsx";

/**
 * The page where a person answers an app that asks to connect, and the
 * apps they connected on their account page: which app asks and where the
 * answer goes, that nothing is chosen for them, that what is sent is what
 * they chose, and that the browser leaves only on their answer.
 */

vi.mock("../../src/features/auth/away.ts", () => ({ goAway: vi.fn(() => true) }));
// That Allow waits a moment is tested in `connect-window.test.tsx`; here it answers at once.
vi.mock("../../src/features/connect/settled.ts", async (original) => ({
  ...(await original<typeof import("../../src/features/connect/settled.ts")>()),
  ALLOW_WAIT_MS: 0,
}));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(goAway).mockReset();
  vi.mocked(goAway).mockReturnValue(true);
});

const ANSWER = /^\/api\/v1\/agents\/connect\/answer$/;
const READ = /^\/api\/v1\/agents\/connect$/;
const SOURCES = /^\/api\/v1\/datasources$/;

/** Ana, signed in, at the page an app sent her to. */
function asked(
  options: Parameters<FakeBrowserNovi["addAppRequest"]>[0] = {},
  prepare: (api: FakeBrowserNovi) => void = () => {},
) {
  const user = userEvent.setup();
  const api = new FakeBrowserNovi();
  const ana = api.addPerson("Ana");
  api.signedIn = ana.id;
  prepare(api);
  const address = api.addAppRequest(options);
  const tab = openTab(api, address);
  return { user, api, ana, address, tab };
}

/** What the page sent as its answers. */
const answers = (api: FakeBrowserNovi) =>
  api.wire
    .callsTo("POST", ANSWER)
    .map((call) => connectRoutes.answer.body?.parse(call.body))
    .map((body) => body?.allow);

const allow = () => screen.getByRole("button", { name: "Allow" });
const decline = () => screen.getByRole("button", { name: "Decline" });

describe("what the page says of an app", () => {
  it("gives its name as its own word, where it is from, and the host the answer goes to apart from the rest", async () => {
    asked({
      app: { name: "Claude", kind: "document", address: "https://claude.example/client.json" },
      sendTo: "https://claude.example.attacker.test/callback?x=1",
    });
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    expect(screen.getByText("It calls itself").nextElementSibling?.textContent).toBe("Claude");
    expect(screen.getByText("From").nextElementSibling?.textContent).toBe("claude.example");
    const back = screen.getByText("Sends you back to").nextElementSibling;
    // The host by itself, whole, so one that only begins like another is seen.
    expect(back?.querySelector("strong")?.textContent).toBe("claude.example.attacker.test");
    expect(back?.textContent).toContain("https://claude.example.attacker.test/callback?x=1");
    expect(screen.getByText("Signed in as ana@example.com.")).toBeTruthy();
  });

  it("says when an administrator registered it, whose word the name then is", async () => {
    asked({ app: { name: "Reports bot", kind: "registered", address: null } });
    expect((await screen.findByText("Registered here as")).nextElementSibling?.textContent).toBe(
      "Reports bot",
    );
    expect(screen.queryByText("It calls itself")).toBeNull();
    expect(screen.queryByText("From")).toBeNull();
  });

  it("warns that any program here could be asking, when the answer stays on this computer", async () => {
    asked({ sendTo: "http://127.0.0.1:33418/callback" });
    const back = (await screen.findByText("Sends you back to")).nextElementSibling;
    expect(back?.querySelector("strong")?.textContent).toBe("This computer");
    expect(back?.textContent).toContain("http://127.0.0.1:33418/callback");
    expect(screen.getByText(/^Any program on this computer could be asking/)).toBeTruthy();
  });

  it("draws what an app says as text, and none of its addresses as a link or a picture", async () => {
    const { tab } = asked({
      app: {
        name: '<img src="https://evil.test/x.png" onerror="alert(1)"> <a href="https://evil.test">Novi</a>',
        kind: "document",
        address: "https://claude.example/client.json",
      },
    });
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    expect(screen.getByText(/^<img src=/)).toBeTruthy();
    expect(tab.view.container.querySelectorAll("img")).toHaveLength(0);
    expect(tab.view.container.querySelectorAll("a")).toHaveLength(0);
    expect(goAway).not.toHaveBeenCalled();
  });
});

describe("what a person allows", () => {
  it("is reading at least, which the page says before anything is chosen", async () => {
    asked({ scopes: ["content:read"] });
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    expect(
      screen.getByText(
        "It can read the questions, dashboards, and collections you can see, and the names of data sources and their tables. What it reads leaves Novi.",
      ),
    ).toBeTruthy();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByText("It stays connected for 30 days.")).toBeTruthy();
  });

  it("is nothing beyond reading until they choose, whatever the app asked for", async () => {
    const { user, api } = asked();
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    for (const box of screen.getAllByRole("checkbox")) {
      expect((box as HTMLInputElement).checked).toBe(false);
    }
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() =>
      expect(goAway).toHaveBeenCalledExactlyOnceWith("https://claude.example/callback?code=fake"),
    );
    expect(answers(api)).toEqual([
      {
        scopes: [],
        dataSourceIds: null,
        collectionIds: null,
        expiresInDays: 30,
        password: "correct horse",
      },
    ]);
  });

  it("is what they chose, a choice needing another going with it", async () => {
    const { user, api, ana } = asked();
    await user.click(await screen.findByRole("checkbox", { name: "Run queries and see rows" }));
    await user.click(screen.getByRole("checkbox", { name: "Write SQL" }));
    await user.click(screen.getByRole("checkbox", { name: "Run queries and see rows" }));
    await user.click(screen.getByRole("checkbox", { name: "Save drafts for me to open" }));
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(answers(api).map((each) => each?.scopes)).toEqual([["drafts:write"]]);
    expect(api.liveTokens(ana).map((token) => token.scopes)).toEqual([
      ["content:read", "drafts:write"],
    ]);
  });

  it("is every data source, by that name, until they choose one; and is kept to what they choose", async () => {
    const { user, api, ana } = asked({}, (novi) => {
      novi.addSource("Shop");
      novi.addSource("Weather");
    });
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const sources = () => screen.getByRole("combobox", { name: "Data sources" });
    expect(sources().textContent).toBe("Every data source");
    await user.click(sources());
    await user.click(await screen.findByRole("option", { name: "Weather" }));
    expect(sources().textContent).toBe("Weather");
    // How long it lasts is said with the choices closed, and follows them.
    expect(screen.getByText("It stays connected for 30 days.")).toBeTruthy();
    await user.click(screen.getByRole("combobox", { name: "Expires after" }));
    await user.click(await screen.findByRole("option", { name: "7 days" }));
    expect(screen.getByText("It stays connected for 7 days.")).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: /^Only one collection/ }));
    await user.click(screen.getByLabelText("Collection"));
    await user.click(await screen.findByRole("button", { name: "My items" }));
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    const [token] = api.liveTokens(ana);
    expect(token?.dataSources?.map((each) => each.name)).toEqual(["Weather"]);
    expect(token?.collections?.map((each) => each.id)).toEqual([ana.personalCollectionId]);
    const life = Date.parse(token?.expiresAt ?? "") - Date.parse(token?.createdAt ?? "");
    expect(life).toBe(7 * 24 * 60 * 60_000);
  });

  it("goes back to every data source, which is sent as no limit", async () => {
    const { user, api } = asked({}, (novi) => novi.addSource("Shop"));
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    for (const name of ["Shop", "Every data source"]) {
      await user.click(screen.getByRole("combobox", { name: "Data sources" }));
      await user.click(await screen.findByRole("option", { name }));
    }
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(answers(api).map((each) => each?.dataSourceIds)).toEqual([null]);
  });

  it("stays the data source they chose when it is gone since, which it says", async () => {
    const { user, api, tab } = asked({}, (novi) => {
      novi.addSource("Shop");
      novi.addSource("Weather");
    });
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    const sources = screen.getByRole("combobox", { name: "Data sources" });
    await user.click(sources);
    await user.click(await screen.findByRole("option", { name: "Weather" }));
    const chosen = api.sources.find((source) => source.name === "Weather");
    api.sources = api.sources.filter((source) => source !== chosen);
    await act(() =>
      tab.app.queryClient().invalidateQueries({ queryKey: ["api", datasourceRoutes.list.path] }),
    );
    await waitFor(() => expect(sources.textContent).toBe("A data source you no longer see"));
    // Never every one of them instead.
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(answers(api).map((each) => each?.dataSourceIds)).toEqual([[chosen?.id]]);
  });

  it("says that the data sources are loading", async () => {
    let held: ReturnType<FakeBrowserNovi["wire"]["hold"]> | undefined;
    const { user } = asked({}, (novi) => {
      novi.addSource("Shop");
      held = novi.wire.hold("GET", SOURCES);
    });
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    expect(screen.getByText("Loading the data sources")).toBeTruthy();
    held?.end();
    await waitFor(() => expect(screen.queryByText("Loading the data sources")).toBeNull());
    await user.click(screen.getByRole("combobox", { name: "Data sources" }));
    expect(await screen.findByRole("option", { name: "Shop" })).toBeTruthy();
  });

  it("says that the data sources could not be loaded, and reads them again when asked", async () => {
    let mend = () => {};
    const { user } = asked({}, (novi) => {
      novi.addSource("Shop");
      mend = novi.wire.failWhile("GET", SOURCES, () =>
        refuse(503, "unavailable", "Novi cannot reach its database."),
      );
    });
    await user.click(await screen.findByRole("button", { name: "Advanced options" }));
    expect(await screen.findByText("Data sources could not be loaded.")).toBeTruthy();
    // What is sent meanwhile is still said.
    const sources = screen.getByRole("combobox", { name: "Data sources" });
    expect(sources.textContent).toBe("Every data source");
    mend();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Data sources could not be loaded.")).toBeNull());
    await user.click(sources);
    expect(await screen.findByRole("option", { name: "Shop" })).toBeTruthy();
  });

  it("is offered only as far as the server says it can be given", async () => {
    asked({ scopes: ["content:read", "drafts:write"] });
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    expect(screen.getByRole("checkbox", { name: "Save drafts for me to open" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Run queries and see rows" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Write SQL" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Publish its drafts" })).toBeNull();
  });

  it("asks for the password first, and says when it is wrong, keeping what was chosen", async () => {
    const { user, api, ana } = asked();
    await user.click(await screen.findByRole("checkbox", { name: "Save drafts for me to open" }));
    await user.click(allow());
    expect(screen.getByText("Enter your password.")).toBeTruthy();
    expect(answers(api)).toHaveLength(0);

    await user.type(screen.getByLabelText("Your password"), "not it");
    await user.click(allow());
    expect(await screen.findByText("That password is not right.")).toBeTruthy();
    expect(goAway).not.toHaveBeenCalled();
    expect(api.liveTokens(ana)).toHaveLength(0);

    await user.clear(screen.getByLabelText("Your password"));
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(api.liveTokens(ana)[0]?.scopes).toContain("drafts:write");
  });

  it("waits for a provider's sign-in, which comes back to the same request", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    const okta = { id: newId(), name: "Okta" };
    api.providers.push({ ...okta, enabled: true });
    api.signInWays.set(ana.id, {
      canChangePassword: false,
      password: false,
      providers: [okta],
      sessionProvider: okta,
    });
    api.signedIn = ana.id;
    api.signedInRecently = false;
    const address = api.addAppRequest();
    const tab = openTab(api, address);
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    expect(screen.queryByLabelText("Your password")).toBeNull();
    await user.click(allow());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Sign in again to connect an app");
    await user.click(within(alert).getByRole("button", { name: "Continue with Okta" }));
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    expect(api.starts).toEqual([{ providerId: okta.id, returnTo: address }]);
    expect(api.liveTokens(ana)).toHaveLength(0);

    tab.view.unmount();
    tab.app.close();
    openTab(api, api.providerSignedIn(ana));
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(2));
    expect(api.liveTokens(ana)).toHaveLength(1);
  });
});

describe("what a person's answer does", () => {
  it("declines without a password, keeps nothing, and tells the app", async () => {
    const { user, api, ana } = asked();
    await user.click(await screen.findByRole("checkbox", { name: "Save drafts for me to open" }));
    await user.click(decline());
    await waitFor(() =>
      expect(goAway).toHaveBeenCalledExactlyOnceWith(
        "https://claude.example/callback?error=access_denied",
      ),
    );
    expect(answers(api)).toEqual([null]);
    expect(api.liveTokens(ana)).toHaveLength(0);
  });

  it("is sent once, however often a button is pressed, and the page waits until the browser has left", async () => {
    const { user, api } = asked();
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    const held = api.wire.hold("POST", ANSWER);
    await user.click(allow());
    await user.click(allow());
    await user.click(decline());
    await user.type(screen.getByLabelText("Your password"), "{Enter}");
    expect(held.count()).toBe(1);
    held.end();
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
    // On its way: neither answer can be given again.
    await user.click(allow());
    await user.click(decline());
    expect(answers(api)).toHaveLength(1);
    expect(goAway).toHaveBeenCalledTimes(1);
  });

  it("goes nowhere when it comes after the page was left", async () => {
    const { user, api, tab } = asked();
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    const held = api.wire.hold("POST", ANSWER);
    await user.click(allow());
    await waitFor(() => expect(held.count()).toBe(1));
    tab.view.unmount();
    held.end();
    await Promise.resolve();
    expect(goAway).not.toHaveBeenCalled();
  });

  it.each<[string, (api: FakeBrowserNovi, request: AppRequest) => void]>([
    ["the page was open too long", (api) => api.pass(TICKET_MS)],
    ["the app may be given more since", (_, request) => void request.scopes.push("data:read")],
    ["the app may be given less since", (_, request) => void request.scopes.pop()],
  ])("is refused when %s, and nothing is given", async (_, since) => {
    const { user, api, ana, address } = asked({ scopes: ["content:read", "drafts:write"] });
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    const request = api.appRequests.get(address.split("request=")[1] ?? "");
    if (!request) throw new Error("The request is gone.");
    since(api, request);
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    expect(await screen.findByText(/^This page is out of date/)).toBeTruthy();
    expect(goAway).not.toHaveBeenCalled();
    expect(api.liveTokens(ana)).toHaveLength(0);
    // Read again, it is asked as it is now, and can be answered.
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(screen.queryByText(/^This page is out of date/)).toBeNull());
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    await waitFor(() => expect(goAway).toHaveBeenCalledTimes(1));
  });

  it("is refused when the app is not what the page showed, and reading again shows what it is now", async () => {
    const { user, api, address } = asked();
    await screen.findByText("Claude");
    const request = address.split("request=")[1] ?? "";
    const now = api.appRequests.get(request);
    if (!now) throw new Error("The request is gone.");
    api.appRequests.set(request, { ...now, app: { ...now.app, name: "Something else" } });
    await user.click(await screen.findByRole("checkbox", { name: "Save drafts for me to open" }));
    await user.type(screen.getByLabelText("Your password"), "correct horse");
    await user.click(allow());
    expect(await screen.findByText(/^This page is out of date/)).toBeTruthy();
    expect(goAway).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(await screen.findByText("Something else")).toBeTruthy();
    // Another question: nothing chosen for the last one is chosen for it.
    const drafts = screen.getByRole("checkbox", { name: "Save drafts for me to open" });
    expect((drafts as HTMLInputElement).checked).toBe(false);
  });

  it("says so when the app's address is one the browser cannot open", async () => {
    vi.mocked(goAway).mockReturnValue(false);
    const { user } = asked();
    await screen.findByRole("heading", { name: "Let an app use Novi as you?" });
    await user.click(decline());
    expect(
      await screen.findByText("The app gave an address your browser cannot open."),
    ).toBeTruthy();
  });
});

describe("a request that cannot be answered", () => {
  it("of an app nobody knows is told here, with no way to be sent anywhere", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    api.signedIn = api.addPerson("Ana").id;
    openTab(api, `/connect?request=r.${"A".repeat(20)}`);
    expect(await screen.findByRole("heading", { name: "This app cannot connect" })).toBeTruthy();
    expect(screen.getByText("Novi does not know the app that sent you here.")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    await user.keyboard("{Enter}");
    expect(goAway).not.toHaveBeenCalled();
  });

  it("is never followed back by itself: the person is shown where, and presses the button", async () => {
    const { user } = asked({
      sendTo: "https://evil.test/callback",
      wrong: "The app asked in a way Novi does not take. Its maker has to change it.",
    });
    expect(await screen.findByRole("heading", { name: "“Claude” cannot connect" })).toBeTruthy();
    expect(
      screen.getByText("Sends you back to").nextElementSibling?.querySelector("strong")
        ?.textContent,
    ).toBe("evil.test");
    expect(goAway).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Return to the app" }));
    expect(goAway).toHaveBeenCalledExactlyOnceWith(
      "https://evil.test/callback?error=invalid_request",
    );
  });

  it.each([
    ["nothing", "/connect"],
    ["something that is no request", "/connect?request=https://evil.test"],
    ["a number", "/connect?request=5"],
  ])("with %s in the address asks the server nothing", async (_, address) => {
    const api = new FakeBrowserNovi();
    api.signedIn = api.addPerson("Ana").id;
    openTab(api, address);
    expect(await screen.findByText(/^This link is not complete/)).toBeTruthy();
    expect(api.wire.callsTo("POST", READ)).toHaveLength(0);
  });

  it("because the server could not be asked can be tried again", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    api.signedIn = api.addPerson("Ana").id;
    const address = api.addAppRequest();
    api.wire.interrupt("POST", READ, () =>
      refuse(503, "unavailable", "Novi could not check the app at claude.example."),
    );
    openTab(api, address);
    expect(await screen.findByText(/^Novi could not check the app/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /retry|try again/i }));
    expect(
      await screen.findByRole("heading", { name: "Let an app use Novi as you?" }),
    ).toBeTruthy();
  });
});

describe("someone who is not signed in", () => {
  it("signs in first and comes back to the same request", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana: Person = api.addPerson("Ana");
    const tab = openTab(api, api.addAppRequest());
    await signIn(user, tab, ana);
    expect(
      await screen.findByRole("heading", { name: "Let an app use Novi as you?" }),
    ).toBeTruthy();
    expect(tab.path()).toBe("/connect");
    // Nothing of the app was asked for before there was someone to ask.
    const reads = api.wire.calls.findIndex((call) => READ.test(call.path));
    const signedIn = api.wire.calls.findIndex((call) => call.path.endsWith("/auth/sign-in"));
    expect(signedIn).toBeGreaterThanOrEqual(0);
    expect(reads).toBeGreaterThan(signedIn);
  });
});

describe("the apps a person connected", () => {
  const claude = {
    kind: "document" as const,
    address: "https://claude.example/client.json",
    sentTo: "claude.example",
  };

  it("are listed apart from their tokens, by the host and not only the name, and disconnected", async () => {
    const user = userEvent.setup();
    const api = new FakeBrowserNovi();
    const ana = api.addPerson("Ana");
    api.addToken(ana, "My script");
    api.addToken(ana, "Claude", { app: claude, scopes: ["content:read", "drafts:write"] });
    api.signedIn = ana.id;
    openTab(api, "/account");
    const apps = await screen.findByRole("list", { name: "Connected apps" });
    const row = within(apps).getByText("Claude").closest("li");
    expect(row?.textContent).toContain("claude.example");
    expect(row?.textContent).toContain("Saves drafts");
    expect(row?.textContent).toContain("Connected Nov 20, 2026");
    expect(row?.textContent).toContain("Not used yet");
    expect(within(apps).queryByText("My script")).toBeNull();
    const tokens = screen.getByRole("list", { name: "Tokens" });
    expect(within(tokens).getByText("My script")).toBeTruthy();
    expect(within(tokens).queryByText("Claude")).toBeNull();

    await user.click(within(apps).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Disconnect “Claude”?" });
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(await within(apps).findByText("Disconnected")).toBeTruthy();
    expect(api.liveTokens(ana).map((token) => token.name)).toEqual(["My script"]);
  });

  it("are given an address to connect to, where signing in is possible, and not elsewhere", async () => {
    const api = new FakeBrowserNovi();
    api.signedIn = api.addPerson("Ana").id;
    const tab = openTab(api, "/account");
    const address = await tab.page().findByLabelText("Server address");
    expect((address as HTMLInputElement).value).toMatch(/\/mcp$/);
    tab.view.unmount();
    tab.app.close();

    api.tokenPolicy = { ...api.tokenPolicy, signingIn: false };
    const other = openTab(api, "/account");
    await other.page().findByRole("button", { name: "New token" });
    expect(other.page().queryByLabelText("Server address")).toBeNull();
  });
});
