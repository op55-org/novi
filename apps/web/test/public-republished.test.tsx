import {
  AUTO_VISUALIZATION,
  CLOSED_LINK,
  newId,
  type PublicPage,
  visitorRoutes as visit,
} from "@novi/core";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicView } from "../src/features/public/PublicView.tsx";
import { column, resultOf } from "./dashboards/harness.tsx";
import { observers } from "./observers.ts";
import { useBoxes } from "./visualization/harness.tsx";
import { ok, refuse, Wire } from "./wire.ts";

afterEach(() => vi.unstubAllGlobals());

const [sales, notes] = [newId(), newId()];
const place = { x: 0, y: 0, w: 6, h: 4 };
const question = (title: string, tabId: string, filters: string[] = []) => ({
  id: newId(),
  kind: "question" as const,
  title,
  visualization: AUTO_VISUALIZATION,
  ...place,
  tabId,
  filters,
});
const first: PublicPage = {
  publicationId: newId(),
  kind: "dashboard",
  timeZone: "UTC",
  name: "Before",
  tabs: [
    { id: sales, name: "Sales" },
    { id: notes, name: "Notes" },
  ],
  parameters: [
    { id: "total", slug: "total", name: "Total", type: "number", operator: "greater-than" },
    { id: "region", slug: "region", name: "Region", type: "text", values: { source: "targets" } },
  ],
  cards: [
    question("Orders", sales, ["total"]),
    question("Customers", sales),
    question("Remarks", notes),
    {
      id: newId(),
      kind: "link",
      title: "More",
      url: "https://shop.example",
      ...place,
      tabId: notes,
    },
  ],
};

/**
 * A visitor at a link that is published again at `publish`; the server
 * answers for its last copy only. Every card is in view, unless `Observer`
 * says when each comes into it.
 */
function visitor(Observer?: unknown) {
  vi.stubGlobal("IntersectionObserver", Observer);
  let page = first;
  const wire = new Wire(({ path, body }) => {
    if (path === visit.page.path) return ok(page);
    if (body?.publicationId !== page.publicationId)
      return refuse(409, "conflict", "The page changed.");
    if (path === visit.values.path)
      return ok({
        values: [{ value: "North" }],
        truncated: false,
        timedOut: false,
        someFailed: false,
      });
    if (path === visit.run.path)
      return ok({
        type: "result",
        result: resultOf(
          [column("count", "Count", "aggregation", "integer")],
          [[page === first ? 29 : 31]],
        ),
      });
    return refuse(404, "not-found", CLOSED_LINK);
  });
  vi.stubGlobal("fetch", wire.fetch);
  render(<PublicView token="novi_pub_test" />);
  return {
    wire,
    user: userEvent.setup(),
    publish: (changes: Partial<PublicPage> = {}) => {
      page = { ...first, name: "After", ...changes, publicationId: newId() };
      return page;
    },
    /** The requests sent to run a card or list a filter's values. */
    asked: () => wire.callsTo("POST", /./).length,
  };
}
const main = () => screen.getByRole("main");
const failed = () => screen.queryByText(/cannot be shown|could not be listed/);

describe("a visitor's page that is published again", () => {
  useBoxes(1200, 800);

  it("stays while the new copy is read, out of date and taking no clicks, then changes in one step", async () => {
    const { wire, user, publish, asked } = visitor();
    await waitFor(() => expect(screen.getAllByText("29")).toHaveLength(2));
    const pages = wire.hold("GET", /page$/);
    const latest = publish();
    const tab = (name: string) => screen.getByRole("tab", { name });
    await user.click(tab("Notes"));
    await waitFor(() => expect(pages.count()).toBe(1));
    await waitFor(() => expect(main().getAttribute("aria-busy")).toBe("true"));

    // All of the old copy is there, its card waiting, and the keyboard where it was.
    expect(screen.getByRole("heading", { name: "Before" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Remarks" })).toBeTruthy();
    expect(failed()).toBeNull();
    expect(document.activeElement).toBe(tab("Notes"));
    // None of it takes a click or a key.
    const sent = asked();
    await user.click(tab("Sales"));
    tab("Notes").focus();
    await user.keyboard("{ArrowLeft}");
    expect(tab("Notes").getAttribute("aria-selected")).toBe("true");
    expect(fireEvent.click(screen.getByRole("link", { name: /More/ }))).toBe(false);
    await user.click(screen.getByRole("button", { name: /^Total/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(asked()).toBe(sent);

    tab("Notes").focus();
    pages.end();
    await screen.findByRole("heading", { name: "After" });
    expect(main().getAttribute("aria-busy")).toBeNull();
    expect(tab("Notes").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Notes"));
    await screen.findByText("31");
    expect(wire.callsTo("POST", /run$/).at(-1)?.body?.publicationId).toBe(latest.publicationId);
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
    // It takes clicks again.
    await user.click(tab("Sales"));
    await screen.findByRole("region", { name: "Orders" });
  });

  it("leaves what the old copy was asked waiting, not failed, and asks it of the new one", async () => {
    const { wire, user, publish } = visitor();
    const runs = wire.hold("POST", /run$/);
    await waitFor(() => expect(runs.count()).toBe(2));
    const pages = wire.hold("GET", /page$/);
    const latest = publish();
    // Not for a moment either: each change of the page is looked at.
    const failures: string[] = [];
    const watch = new MutationObserver(() => {
      const words = failed()?.textContent;
      if (words) failures.push(words);
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    // The filter's list is refused, and the cards' requests are stopped with it.
    await user.click(screen.getByRole("button", { name: /^Region/ }));
    const region = within(await screen.findByRole("dialog", { name: "Region" }));
    await waitFor(() => expect(main().getAttribute("aria-busy")).toBe("true"));
    expect(runs.count()).toBe(0);
    expect(region.getByText("Loading values")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Orders" })).toBeTruthy();

    pages.end();
    await user.click(await region.findByText("North"));
    runs.end();
    await waitFor(() => expect(screen.getAllByText("31")).toHaveLength(2));
    watch.disconnect();
    expect(failures).toEqual([]);
    const since = wire.calls.slice(wire.calls.findLastIndex((call) => call.method === "GET") + 1);
    expect(since.map((call) => call.body?.publicationId)).toEqual(
      since.map(() => latest.publicationId),
    );
  });

  it("asks nothing more of the old copy, not for a card that comes into view either", async () => {
    const { Observer, show } = observers();
    const { wire, user, publish, asked } = visitor(Observer);
    await screen.findByRole("region", { name: "Orders" });
    show("[aria-label=Orders]");
    await screen.findByText("29");
    const pages = wire.hold("GET", /page$/);
    publish();
    await user.click(screen.getByRole("button", { name: /^Region/ }));
    await waitFor(() => expect(main().getAttribute("aria-busy")).toBe("true"));
    const sent = asked();
    show("[aria-label=Customers]");
    await new Promise((next) => setTimeout(next, 0));
    expect(asked()).toBe(sent);
    pages.end();
    await waitFor(() => expect(screen.getAllByText("31")).toHaveLength(2));
    expect(wire.callsTo("GET", /page$/)).toHaveLength(2);
  });

  it("leaves the keyboard in a filter whose values are read again, not at the top of the page", async () => {
    const { Observer, show } = observers();
    const { wire, user, publish } = visitor(Observer);
    await user.click(await screen.findByRole("button", { name: /^Region/ }));
    const region = await screen.findByRole("dialog", { name: "Region" });
    const north = await within(region).findByRole("radio", { name: "North" });
    north.focus();
    const pages = wire.hold("GET", /page$/);
    const values = wire.hold("POST", /values$/);
    publish();
    // A card that comes into view tells of the new copy.
    show("[aria-label=Orders]");
    await waitFor(() => expect(main().getAttribute("aria-busy")).toBe("true"));
    expect(document.activeElement).toBe(north);
    pages.end();
    await screen.findByRole("heading", { name: "After" });
    expect(north.isConnected).toBe(false);
    expect(document.activeElement).toBe(region);
    values.end();
    const again = await within(region).findByRole("radio", { name: "North" });
    await user.tab();
    expect(document.activeElement).toBe(again);
  });

  describe("with a filter open and a number being typed in it", () => {
    /** The page is published again, and says so to a card, as the number is typed. */
    async function typing(changes?: Partial<PublicPage>) {
      const { wire, user, publish } = visitor();
      const runs = wire.hold("POST", /run$/);
      const refused = wire.failWhile("POST", /run$/, () =>
        refuse(409, "conflict", "The page changed."),
      );
      await waitFor(() => expect(runs.count()).toBe(2));
      refused();
      await user.click(screen.getByRole("button", { name: /^Total/ }));
      await user.type(screen.getByRole("textbox", { name: "Total" }), "58");
      const pages = wire.hold("GET", /page$/);
      publish(changes);
      runs.end();
      await waitFor(() => expect(main().getAttribute("aria-busy")).toBe("true"));
      return { wire, user, pages };
    }

    it("keeps both, and the keyboard there, and takes the number once the new copy is there", async () => {
      const { wire, user, pages } = await typing();
      const total = screen.getByRole("textbox", { name: "Total" });
      expect(document.activeElement).toBe(total);
      await user.keyboard("0{Enter}");
      expect(screen.getByRole("dialog", { name: "Total" })).toBeTruthy();
      pages.end();
      await screen.findByRole("heading", { name: "After" });
      expect(document.activeElement).toBe(total);
      expect(total).toHaveProperty("value", "580");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() =>
        expect(wire.callsTo("POST", /run$/).at(-1)?.body?.parameters).toEqual({ total: "580" }),
      );
    });

    it("drops what was typed when the new copy has another filter in its place", async () => {
      const [total, ...rest] = first.parameters;
      if (!total) throw new Error("The page has filters.");
      const { wire, user, pages } = await typing({
        parameters: [{ ...total, name: "Discount" }, ...rest],
      });
      const sent = wire.callsTo("POST", /run$/).length;
      pages.end();
      await screen.findByRole("heading", { name: "After" });
      const discount = await screen.findByRole("dialog", { name: "Discount" });
      expect(discount.contains(document.activeElement)).toBe(true);
      expect(within(discount).getByRole("textbox", { name: "Discount" })).toHaveProperty(
        "value",
        "",
      );
      await user.click(within(discount).getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(wire.callsTo("POST", /run$/).length).toBeGreaterThan(sent));
      // Applied as it stood: with nothing in it.
      for (const run of wire.callsTo("POST", /run$/).slice(sent))
        expect([{}, { total: null }]).toContainEqual(run.body?.parameters);
    });

    it("closes it when the new copy has no such filter", async () => {
      const { pages } = await typing({ parameters: first.parameters.slice(1) });
      pages.end();
      await screen.findByRole("heading", { name: "After" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("button", { name: /^Total/ })).toBeNull();
      // The keyboard goes on from the page.
      expect(document.activeElement).toBe(main());
      await waitFor(() => expect(screen.getAllByText("31")).toHaveLength(2));
      expect(document.activeElement).toBe(main());
    });
  });
});
