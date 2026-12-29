import { CACHE_TTL_SECONDS_RANGE, STATEMENT_LIMIT_RANGE } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENGINES, engine } from "./engines.ts";
import { FakeNovi, openApp, savedSource } from "./harness.tsx";

/**
 * How long a data source's results are kept and how many queries it runs
 * at once: both under the form's Advanced options, with the contract's
 * bounds and the engine's default.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const patches = (api: FakeNovi) => api.callsTo("PATCH", /^\/api\/v1\/datasources\//);
const keep = () => screen.getByRole("combobox", { name: /^Keep results/ });
const atOnce = () => screen.getByRole("textbox", { name: "Queries at once" }) as HTMLInputElement;

function warehouse(api: FakeNovi, overrides: Parameters<typeof savedSource>[1] = {}) {
  const source = savedSource(engine("postgres"), {
    settings: { host: "db.internal", port: 5432, database: "shop", user: "reader", tls: "require" },
    secrets: { password: { set: true }, caCertificate: { set: false } },
    ...overrides,
  });
  api.seed(source);
  return source;
}

async function advanced(user: UserEvent) {
  await user.click(await screen.findByRole("button", { name: "Advanced options" }));
}

async function choose(user: UserEvent, choice: string) {
  await user.click(keep());
  await user.click(await screen.findByRole("option", { name: choice }));
}

describe("how long results are kept, and queries at once", () => {
  it("shows results off and the engine's default until someone sets them, and saves both", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    api.engines = api.engines.map((each) =>
      each.id === "postgres" ? { ...each, defaultStatementLimit: 5 } : each,
    );
    const source = warehouse(api);
    openApp(`/admin/datasources/${source.id}`, api);
    await advanced(user);
    expect(keep().textContent).toBe("Off");
    expect(atOnce().value).toBe("");
    expect(atOnce().placeholder).toBe("5");

    await choose(user, "1 hour");
    await user.type(atOnce(), "12");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.sources.get(source.id)).toMatchObject({
        cacheTtlSeconds: 3600,
        statementLimit: 12,
      }),
    );
    // Only what changed, on the revision it was read at, and no test of a connection left alone.
    expect(patches(api).map((call) => call.body)).toEqual([
      { cacheTtlSeconds: 3600, statementLimit: 12, revision: source.revision },
    ]);
    expect(api.callsTo("POST", /\/test$/)).toHaveLength(0);
  });

  it("turns keeping results off, and goes back to the engine's default", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api, { cacheTtlSeconds: 3600, statementLimit: 4 });
    openApp(`/admin/datasources/${source.id}`, api);
    await advanced(user);
    expect(keep().textContent).toBe("1 hour");
    expect(atOnce().value).toBe("4");

    await choose(user, "Off");
    await user.clear(atOnce());
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]?.body).toEqual({
      cacheTtlSeconds: null,
      statementLimit: null,
      revision: source.revision,
    });
  });

  it("offers lengths the contract takes, and one set another way beside them", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api, { cacheTtlSeconds: 90 });
    openApp(`/admin/datasources/${source.id}`, api);
    await advanced(user);
    expect(keep().textContent).toBe("90 seconds");
    await user.click(keep());
    const offered = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(offered.slice(0, 3)).toEqual(["Off", "1 minute", "90 seconds"]);
    // The longest offered is the longest the contract takes.
    expect(offered.at(-1)).toBe(`${CACHE_TTL_SECONDS_RANGE.max / 86_400} days`);
  });

  it("refuses a number the contract does not take before sending it, and keeps it as typed", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    openApp(`/admin/datasources/${source.id}`, api);
    await advanced(user);
    const { min, max } = STATEMENT_LIMIT_RANGE;
    // The bound is in digits the field takes: a mark between thousands is refused.
    const said = `Enter a whole number from ${min} to ${max}.`;
    for (const typed of [String(min - 1), String(max + 1), "1,000", "2.5"]) {
      await user.clear(atOnce());
      await user.type(atOnce(), typed);
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      expect(await screen.findByText(said)).toBeTruthy();
      expect(atOnce().value).toBe(typed);
      expect(atOnce().getAttribute("aria-invalid")).toBe("true");
    }
    expect(patches(api)).toHaveLength(0);

    await user.clear(atOnce());
    await user.type(atOnce(), String(max));
    expect(screen.queryByText(said)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.sources.get(source.id)?.statementLimit).toBe(max));
  });

  it("has a name no engine's own setting takes", () => {
    const own = ["Keep results", "Queries at once"];
    const taken = ENGINES.flatMap(({ id, form }) =>
      form.sections
        .flatMap((section) => section.controls)
        .filter((control) => own.includes(control.label))
        .map((control) => `${id}: ${control.label}`),
    );
    expect(taken).toEqual([]);
  });

  it.each([
    ["sqlite", { path: "/data/files/shop.db" }],
    ["duckdb", { path: "/data/files/shop.duckdb" }],
  ])("stands beside the size of the pool, named for what it is: %s", async (id, settings) => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine(id), { settings });
    api.seed(source);
    openApp(`/admin/datasources/${source.id}`, api);
    await advanced(user);
    expect(screen.getAllByLabelText("Queries at once")).toHaveLength(1);
    expect(screen.getAllByLabelText("Connections at most")).toHaveLength(1);
  });

  it("meets someone else's change as a conflict, and keeps both when asked", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = warehouse(api);
    openApp(`/admin/datasources/${source.id}`, api);
    await advanced(user);
    await choose(user, "5 minutes");
    api.changeElsewhere(source.id, { statementLimit: 3 });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Someone else changed this data source",
    });
    expect(within(dialog).getByText("Queries at once")).toBeTruthy();
    expect(within(dialog).queryByText("Keep results")).toBeNull();
    expect(api.sources.get(source.id)?.cacheTtlSeconds).toBeNull();

    await user.click(
      within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(atOnce().value).toBe("3");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.sources.get(source.id)).toMatchObject({ cacheTtlSeconds: 300, statementLimit: 3 }),
    );
    expect(patches(api).at(-1)?.body).toEqual({
      cacheTtlSeconds: 300,
      revision: source.revision + 1,
    });
  });

  it.each([
    ["1 day", 86_400],
    // Off is said, or the source would have the default.
    ["Off", null],
  ])("starts at 5 minutes as a source is added, and can be set there: %s", async (choice, sent) => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    openApp("/admin/datasources/new?engine=sqlite", api);
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "Shop");
    await user.type(
      screen.getByRole("textbox", { name: /File on the server that runs Novi/ }),
      "/data/shop.db",
    );
    await advanced(user);
    expect(keep().textContent).toBe("5 minutes");
    await choose(user, choice);
    await user.type(atOnce(), "2");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/v1\/datasources$/)).toHaveLength(1));
    expect(api.callsTo("POST", /^\/api\/v1\/datasources$/)[0]?.body).toMatchObject({
      cacheTtlSeconds: sent,
      statementLimit: 2,
    });
    const [added] = api.sources.values();
    expect(added?.cacheTtlSeconds).toBe(sent);
  });
});
