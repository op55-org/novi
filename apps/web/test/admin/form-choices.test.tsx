import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engine } from "./engines.ts";
import { FakeNovi, openApp, refuse, savedSource } from "./harness.tsx";

afterEach(() => vi.unstubAllGlobals());

const route = /\/forms\/choices$/;
const name = "Search or type a name";
const picker = () => screen.getByRole("combobox", { name: "Table names" });

async function editing() {
  const api = new FakeNovi();
  const source = savedSource(engine("amazon-dynamodb"), {
    settings: {
      region: "eu-west-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      tables: "chosen",
      tableNames: "orders, sales\nproducts",
      splits: "orders: type:kind\nsales: kind",
    },
    secrets: { secretAccessKey: { set: true } },
    settingsVersion: 4,
  });
  api.seed(source);
  const view = openApp(`/admin/datasources/${source.id}`, api);
  await screen.findByRole("combobox", { name: "Table names" });
  return { api, source, view, user: userEvent.setup() };
}

describe("a form's listed choices", () => {
  it("waits for credentials, cancels an obsolete list, and closes on Escape without adding the search", async () => {
    const { api, user, view } = await editing();
    expect(api.callsTo("POST", route)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Replace Secret access key" }));
    const secret = screen.getByLabelText("Secret access key");
    await user.click(picker());
    await screen.findByText("Type a name");
    expect(api.callsTo("POST", route)).toHaveLength(0);
    const held = api.wire.hold("POST", route);
    api.choices = ["before"];
    fireEvent.change(secret, { target: { value: "first-credential" } });
    await waitFor(() => expect(held.count()).toBe(1));
    api.choices = ["after"];
    fireEvent.change(secret, { target: { value: "next-credential" } });
    await waitFor(() => expect(api.callsTo("POST", route)).toHaveLength(2));
    expect(held.count()).toBe(1);
    held.end();
    await screen.findByRole("option", { name: "after" });
    expect(screen.queryByRole("option", { name: "before" })).toBeNull();
    expect(
      JSON.stringify(
        view.queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.queryKey),
      ),
    ).not.toContain("credential");
    const delayed = api.wire.hold("POST", route);
    await user.type(screen.getByRole("combobox", { name }), "not-listed");
    await waitFor(() => expect(delayed.count()).toBe(1));
    expect(screen.queryByRole("option", { name: "after" })).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(delayed.count()).toBe(0));
    expect(screen.queryByRole("button", { name: "Remove not-listed" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(picker()));
    expect(api.callsTo("PATCH", /datasources/)).toHaveLength(0);
  });

  it("retries a failed list, displays markup as text, and keeps typed and saved names through a test", async () => {
    const { api, user, source } = await editing();
    api.choices = ["<b>Books</b>", "Events"];
    api.wire.interrupt("POST", route, () => refuse(502, "datasource-unavailable", "Unavailable"));
    await user.click(picker());
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    const item = await screen.findByRole("option", { name: "<b>Books</b>" });
    expect(item.querySelector("b")).toBeNull();
    await user.click(await screen.findByRole("option", { name: "Events" }));
    const failure = api.wire.failWhile("POST", route, () =>
      refuse(502, "datasource-unavailable", "Unavailable"),
    );
    await user.click(picker());
    await screen.findByRole("button", { name: "Retry" });
    await user.type(screen.getByRole("combobox", { name }), "private{Enter}");
    failure();
    await user.click(screen.getByRole("button", { name: "Remove products" }));
    expect(
      (screen.getByRole("textbox", { name: /Split by attribute.*orders/ }) as HTMLInputElement)
        .value,
    ).toBe("type:kind");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(api.callsTo("POST", /datasources\/test$/)).toHaveLength(1));
    expect(api.callsTo("POST", /datasources\/test$/)[0]?.body).toMatchObject({
      datasourceId: source.id,
      settings: { ...source.settings, tableNames: "orders\nsales\nEvents\nprivate" },
    });
  });

  it("keeps Enter on the exact name when a partial match arrives before it in the list", async () => {
    const { api, user } = await editing();
    api.choices = ["MoreBooks", "Books"];
    await user.click(picker());
    await user.type(screen.getByRole("combobox", { name }), "Books");
    await screen.findByRole("option", { name: "MoreBooks" });
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Remove Books" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove MoreBooks" })).toBeNull();
  });

  it("narrows the page by what was typed and disowns it on leaving the form", async () => {
    const { api, user, view } = await editing();
    api.choices = Array.from({ length: 111 }, (_, i) => `Orders${i}`);
    await user.click(picker());
    await screen.findByRole("button", { name: "Show more" }).then((button) => user.click(button));
    await screen.findByText("11 more");
    await user.type(screen.getByRole("combobox", { name }), "109");
    await screen.findByRole("option", { name: "Orders109" });
    expect(api.callsTo("POST", route).at(-1)?.body?.search).toBe("109");
    const delayed = api.wire.hold("POST", route);
    await user.clear(screen.getByRole("combobox", { name }));
    await waitFor(() => expect(delayed.count()).toBe(1));
    view.unmount();
    expect(delayed.count()).toBe(0);
  });

  it("only takes a suggestion after a key or pointer moves there, including after reopening", async () => {
    const { api, user } = await editing();
    api.choices = ["orders", "ordersArchive", "ordersHistory"];
    await user.click(picker());
    const search = screen.getByRole("combobox", { name });
    await user.type(search, "orders");
    await screen.findByRole("option", { name: "ordersArchive" });
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);
    expect(screen.getByText("Already chosen")).toBeTruthy();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: "Remove ordersArchive" })).toBeNull();
    await user.click(picker());
    await screen.findByRole("option", { name: "ordersArchive" });
    await user.keyboard("{ArrowUp}{Escape}");
    await user.click(picker());
    const last = await screen.findByRole("option", { name: "ordersHistory" });
    const again = screen.getByRole("combobox", { name });
    expect(again.hasAttribute("aria-activedescendant")).toBe(false);
    fireEvent.mouseMove(last);
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Remove ordersHistory" })).toBeTruthy();
    await user.click(picker());
    await user.keyboard("ord");
    await screen.findByRole("option", { name: "ordersArchive" });
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByRole("button", { name: "Remove ordersArchive" })).toBeTruthy();
  });

  it("reads pasted lines and commas once and keeps each split's attribute with its table", async () => {
    const { api, user } = await editing();
    await user.click(picker());
    await user.paste(" Shop, sales\r\nEvents\nShop");
    await user.keyboard("{Enter}");
    const splits = screen.getByRole("combobox", { name: /Split tables/ });
    await user.click(splits);
    await user.paste("Shop: type:kind\n Shop : another\nEvents:  type,kind:code ");
    await user.keyboard("{Enter}");
    const shop = () =>
      screen.getByRole<HTMLInputElement>("textbox", { name: /Split by attribute.*Shop/ });
    const events = () =>
      screen.getByRole<HTMLInputElement>("textbox", { name: /Split by attribute.*Events/ });
    expect(shop().value).toBe("type:kind");
    expect(events().value).toBe(" type,kind:code ");
    await user.click(splits);
    await user.keyboard(" Shop {Enter}");
    expect(shop().value).toBe("type:kind");
    fireEvent.change(events(), { target: { value: " new,name:code " } });
    const list = screen.getByRole("list", { name: "Split tables" });
    await user.click(within(list).getByRole("button", { name: "Remove Shop" }));
    expect(events().value).toBe(" new,name:code ");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() =>
      expect(api.callsTo("POST", /datasources\/test$/)[0]?.body).toMatchObject({
        settings: {
          tableNames: "orders\nsales\nproducts\nShop\nEvents",
          splits: "orders: type:kind\nsales: kind\nEvents:  new,name:code ",
        },
      }),
    );
  });

  it("keeps typing in a reopened search when the previous choice returns focus", async () => {
    const { api, user } = await editing();
    api.choices = ["Shop"];
    await user.click(picker());
    // Reopen in the same turn, before the closing popup restores focus.
    fireEvent.click(await screen.findByRole("option", { name: "Shop" }));
    fireEvent.click(picker());
    const search = screen.getByRole("combobox", { name });
    fireEvent.change(search, { target: { value: "Events" } });
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Remove Shop" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Events" })).toBeTruthy();
  });

  it("keeps focus in the search when Retry succeeds, ready to choose by key", async () => {
    const { api, user } = await editing();
    api.choices = ["Events", "Shop"];
    api.wire.interrupt("POST", route, () => refuse(502, "datasource-unavailable", "Unavailable"));
    await user.click(picker());
    const retry = await screen.findByRole("button", { name: "Retry" });
    await user.tab();
    expect(document.activeElement).toBe(retry);
    await user.keyboard("{Enter}");
    await screen.findByRole("option", { name: "Events" });
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name }));
    await user.keyboard("{ArrowDown}{Enter}");
    expect(screen.getByRole("button", { name: "Remove Events" })).toBeTruthy();
  });

  it.each(["conflict", "rate-limited"])(
    "explains a %s, leaves typing available and avoids a futile Retry",
    async (code) => {
      const { api, user, source } = await editing();
      if (code === "conflict") api.seed({ ...source, settingsVersion: source.settingsVersion + 1 });
      else
        api.wire.interrupt("POST", route, () =>
          refuse(429, "rate-limited", "Too many requests.", { retryAfterSeconds: 45 }),
        );
      await user.click(picker());
      const message =
        code === "conflict"
          ? /The connection changed. Open the data source again./
          : /Too many requests. Try again in 45 seconds./;
      await screen.findByText(message);
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      await user.keyboard("private");
      expect(screen.getByText(message)).toBeTruthy();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("button", { name: "Remove private" })).toBeTruthy();
      expect(api.callsTo("POST", route)).toHaveLength(1);
    },
  );
});
