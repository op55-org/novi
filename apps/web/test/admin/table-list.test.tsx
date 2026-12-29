import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engine } from "./engines.ts";
import { FakeNovi, field, openApp, savedSource, table } from "./harness.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a long list of tables", () => {
  it("keeps one row in view reachable by Tab after it scrolls, and the arrow keys move from it", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { name: "Files" });
    api.seed(
      source,
      Array.from({ length: 300 }, (_, index) =>
        table(source.id, `t${String(index).padStart(3, "0")}`, [field("id")], {
          displayName: `Table ${index}`,
        }),
      ),
    );
    openApp(`/admin/data-model/${source.id}`, api);
    const list = await screen.findByRole("list", { name: "Tables" });
    const scroller = list.parentElement as HTMLElement;

    // Scrolled far from the first table, which is no longer drawn, within the first part read.
    scroller.scrollTop = 76 * 80;
    fireEvent.scroll(scroller);
    expect(within(list).queryByRole("link", { name: /^Table 0\b/ })).toBeNull();

    const reachable = within(list)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("tabindex") === "0");
    expect(reachable).toHaveLength(1);
    expect(reachable[0]?.textContent).toContain("Table 80");

    // Tab from the search box lands on it; Down moves from there.
    await user.click(screen.getByRole("searchbox", { name: "Search tables" }));
    await user.tab();
    expect(document.activeElement?.textContent).toContain("Table 80");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("Table 81");
  });

  it("leaves the arrows and Enter in its search to a letter being composed", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { name: "Files" });
    api.seed(source, [table(source.id, "orders", [field("id")], { displayName: "Orders" })]);
    const { router } = openApp(`/admin/data-model/${source.id}`, api);
    const link = await screen.findByRole("link", { name: /^Orders/ });
    const search = screen.getByRole("searchbox", { name: "Search tables" });
    const path = () => router.state.location.pathname;
    const before = path();
    fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
    expect(document.activeElement).not.toBe(link);
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    await act(async () => {});
    expect(path()).toBe(before);
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(path()).not.toBe(before));
  });
});
