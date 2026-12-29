import { userRoutes } from "@novi/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { type ReactNode, StrictMode, Suspense, startTransition } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useListParts } from "../src/api/index.ts";
import { type Command, CommandPalette, type CommandSearch } from "../src/ui/index.ts";
import { openApp, refuse } from "./admin/harness.tsx";
import { FakePeopleNovi } from "./admin/people/fake.ts";
import { FakeQuestionApi, openQuestion } from "./questions/harness.tsx";

/**
 * When a search asks as someone types, and what is on screen meanwhile:
 * the words are asked for once typing rests, or at once where it had
 * rested before with its answer there (`api/typing.ts`). The clock is the
 * test's, and so is when an answer comes.
 */

/** The pause after which each search takes typing to rest, in milliseconds. */
const LIST_REST = 200;
const PALETTE_REST = 150;
/** How long what is said stands before a screen reader is told it (`ui/Told.tsx`). */
const TOLD = 200;

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** Lets the page read the answers sent and draw them, no time passing for whoever types. */
const landed = async () => {
  for (let turn = 0; turn < 10; turn++) await pass(0);
};
/** What the regions a screen reader listens to hold now. */
const told = () =>
  [...screen.queryAllByRole("status"), ...screen.queryAllByRole("alert")].flatMap(
    (region) => region.textContent || [],
  );
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

/** Holds the clock from here on; what a page loads as it opens is waited for before. */
function holdClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a list searched on the server", () => {
  const USERS = /^\/api\/v1\/users$/;

  async function people(wrap?: (page: ReactNode) => ReactNode) {
    const api = new FakePeopleNovi();
    for (const name of ["Pavla Novak", "Petra Novak", "Petar Horvat"])
      api.addPerson({ name, email: `${name.replace(" ", ".").toLowerCase()}@example.com` });
    const { queryClient } = openApp("/admin/people", api, wrap);
    await screen.findByText("4 people");
    holdClock();
    const field = screen.getByRole("searchbox", { name: "Search people" });
    const asked = () =>
      api
        .callsTo("GET", USERS)
        .flatMap((call) => call.query?.get("q") ?? [])
        .join(" ");
    const rows = () => [...document.querySelectorAll("tbody th a")].map((link) => link.textContent);
    return { api, field, asked, rows, queryClient };
  }

  it("asks for a first letter once typing rests, then at once for one that follows a rest", async () => {
    const { field, asked } = await people();
    type(field, "p");
    await pass(LIST_REST - 1);
    expect(asked()).toBe("");
    await pass(1);
    await landed();
    expect(asked()).toBe("p");

    type(field, "pe");
    await landed();
    expect(asked()).toBe("p pe");
    // Within the pause after it, the next letters wait, and only the last is asked for.
    type(field, "pet");
    await pass(LIST_REST - 1);
    type(field, "petr");
    type(field, "pet");
    type(field, "petr");
    await pass(LIST_REST - 1);
    expect(asked()).toBe("p pe");
    await pass(1);
    expect(asked()).toBe("p pe petr");
  });

  it("asks at once for a word pasted, and for the whole list again once cleared", async () => {
    const { field, asked, rows } = await people();
    type(field, "novak");
    await landed();
    expect(asked()).toBe("novak");
    expect(rows()).toEqual(["Ana Novak", "Pavla Novak", "Petra Novak"]);
    await pass(LIST_REST);
    type(field, "");
    await landed();
    expect(rows()).toHaveLength(4);
  });

  it("asks a slow server only when typing rests, and disowns what nobody waits for", async () => {
    const { api, field, asked, rows } = await people();
    const users = api.hold("GET", USERS, { afterAbort: true });
    type(field, "pe");
    await pass(LIST_REST);
    type(field, "pet");
    await pass(LIST_REST - 1);
    expect(asked()).toBe("pe");
    type(field, "petr");
    await pass(LIST_REST);
    expect(asked()).toBe("pe petr");
    // The newer answer comes first, and the older one changes nothing.
    users.release(1);
    await landed();
    expect(rows()).toEqual(["Petra Novak"]);
    users.release();
    await landed();
    expect(rows()).toEqual(["Petra Novak"]);
  });

  it("withdraws the rows at a letter, shows the answer with its count, and tells it once it stood", async () => {
    const { api, field, rows } = await people();
    type(field, "pe");
    await pass(LIST_REST);
    await landed();
    await pass(TOLD);
    expect(told()).toEqual(["2 matches", "Showing 2 of 2"]);

    const users = api.hold("GET", USERS);
    type(field, "petr");
    await landed();
    expect(rows()).toEqual([]);
    expect(told()).toEqual([]);
    users.end();
    await landed();
    expect(screen.getByText("1 match")).toBeTruthy();
    await pass(TOLD - 1);
    expect(told()).toEqual([]);
    // Shown until now, and not told: it did not last.
    type(field, "petrx");
    await pass(LIST_REST);
    await landed();
    type(field, "petr");
    await landed();
    await pass(TOLD);
    expect(told()).toEqual(["1 match", "Showing 1 of 1"]);
  });

  it.each([
    ["unanswered", true],
    ["answered", false],
  ])(
    "shows the answer kept for words gone back to from others %s, and tells it anew",
    async (_, holds) => {
      const { api, field, rows, asked } = await people();
      type(field, "pet");
      await landed();
      await pass(LIST_REST);
      expect(told()).toContain("2 matches");
      if (holds) api.hold("GET", USERS);
      type(field, "petr");
      await landed();
      type(field, "pet");
      await landed();
      expect(rows()).toEqual(["Petar Horvat", "Petra Novak"]);
      expect(screen.getByText("2 matches")).toBeTruthy();
      expect(asked()).toBe("pet petr");
      expect(told()).toEqual([]);
      await pass(TOLD);
      expect(told()).toContain("2 matches");
    },
  );

  it.each([
    ["is being read again", (api: FakePeopleNovi) => void api.hold("GET", USERS)],
    [
      "could not be read again",
      (api: FakePeopleNovi) => {
        const answer = () => refuse(503, "unavailable", "Try again.");
        api.interrupts.push({ method: "GET", path: USERS, answer });
      },
    ],
  ])("waits for a rest while the list %s", async (_, meets) => {
    const { api, field, asked, queryClient } = await people();
    meets(api);
    act(() => {
      void queryClient.invalidateQueries();
    });
    await landed();
    type(field, "pet");
    await pass(LIST_REST - 1);
    expect(asked()).toBe("");
    await pass(1);
    expect(asked()).toBe("pet");
  });

  it("asks, shows and tells the same under StrictMode, a letter at a time", async () => {
    const { field, asked, rows } = await people((app) => <StrictMode>{app}</StrictMode>);
    for (const words of ["p", "pe", "pet", "petr"]) {
      type(field, words);
      await pass(LIST_REST + TOLD);
      await landed();
    }
    expect(asked()).toBe("p pe pet petr");
    expect(rows()).toEqual(["Petra Novak"]);
    expect(told()).toEqual(["1 match", "Showing 1 of 1"]);
  });

  it("tells that it is loading once that has lasted", async () => {
    const { api, field } = await people();
    const users = api.hold("GET", USERS);
    type(field, "petr");
    await pass(TOLD - 1);
    expect(told()).toEqual([]);
    await pass(1);
    expect(told()).toEqual(["Loading people"]);
    users.end();
    await landed();
    expect(told()).toEqual([]);
  });

  it("ends the request for words that changed, and one that read the list again", async () => {
    const { api, field, queryClient } = await people();
    const users = api.hold("GET", USERS);
    act(() => {
      void queryClient.invalidateQueries();
    });
    await landed();
    expect(users.count()).toBe(1);
    type(field, "p");
    await landed();
    expect(users.count()).toBe(0);
    await pass(LIST_REST);
    expect(users.count()).toBe(1);
    type(field, "pe");
    await landed();
    expect(users.count()).toBe(0);
  });

  it("shows a failure at once, with Retry, and asks a failing server only at rests", async () => {
    const { api, field, asked, rows } = await people();
    const answer = () => refuse(503, "unavailable", "Try again.");
    api.interrupts.push({ method: "GET", path: USERS, answer });
    type(field, "pet");
    await landed();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    await pass(LIST_REST);
    type(field, "petr");
    await pass(LIST_REST - 1);
    expect(asked()).toBe("pet");
    await pass(1);
    await landed();
    expect(asked()).toBe("pet petr");
    expect(rows()).toEqual(["Petra Novak"]);
  });

  it("keeps the count it showed when a drawing of other words is thrown away", async () => {
    const api = new FakePeopleNovi();
    vi.stubGlobal("fetch", api.fetch);
    holdClock();
    const never = new Promise(() => {});
    let thrownAway = false;
    function Count({ words }: { words: string }) {
      const { first } = useListParts(userRoutes.list, {}, (part) => part.users, { search: words });
      if (words === "other") {
        thrownAway = true;
        throw never;
      }
      return <p>{first ? "counted" : "waiting"}</p>;
    }
    const client = new QueryClient();
    const page = (words: string) => (
      <StrictMode>
        <QueryClientProvider client={client}>
          <Suspense fallback="gone">
            <Count words={words} />
          </Suspense>
        </QueryClientProvider>
      </StrictMode>
    );
    const view = render(page("ana"));
    await landed();
    await pass(LIST_REST);
    expect(view.container.textContent).toBe("counted");
    await act(async () => startTransition(() => view.rerender(page("other"))));
    expect(thrownAway).toBe(true);
    view.rerender(page("ana"));
    expect(view.container.textContent).toBe("counted");
  });
});

describe("a list its page switches off", () => {
  it("shows nothing, kept or not", async () => {
    const api = new FakePeopleNovi();
    vi.stubGlobal("fetch", api.fetch);
    holdClock();
    const client = new QueryClient();
    const { result, rerender } = renderHook(
      ({ search, enabled }) =>
        useListParts(userRoutes.list, {}, (part) => part.users, { search, enabled }),
      {
        initialProps: { search: "", enabled: true },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await landed();
    expect(result.current.items).toHaveLength(1);
    rerender({ search: "zed", enabled: true });
    rerender({ search: "", enabled: false });
    expect(result.current.items).toEqual([]);
  });
});

describe("several lists searched together", () => {
  it("shows each as it comes, and tells a failure once whatever the others do", async () => {
    const api = new FakeQuestionApi();
    openQuestion(api, "/question/new");
    await screen.findByRole("option", { name: /^Customers/ });
    holdClock();
    const field = screen.getByRole("combobox", { name: "Search tables and saved questions" });
    const tables = api.wire.hold("GET", /\/table-list$/);
    api.wire.interrupt("GET", /\/questions$/, () => refuse(503, "unavailable", "Try again."));
    type(field, "or");
    fireEvent.keyDown(field, { key: "Enter" });
    await landed();
    expect(screen.queryAllByRole("option")).toEqual([]);
    expect(screen.getByText("Saved questions could not be listed.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    await pass(TOLD - 1);
    expect(told()).toEqual([]);
    tables.end();
    await landed();
    expect(screen.getByRole("option", { name: /^Orders/ })).toBeTruthy();
    await pass(1);
    expect(told()).toEqual(["Saved questions could not be listed."]);
  });
});

describe("the search over everything", () => {
  /** Two searches the test answers: `answers.get("a:rev")` is the first one's for "rev". */
  let answers: Map<string, { found: (...names: string[]) => void; fail: () => void }>;
  let signals: Map<string, AbortSignal>;
  let chosen: string[];
  const command = (label: string): Command => ({
    id: label,
    label,
    run: () => {
      chosen.push(label);
    },
  });
  const search =
    (name: string): CommandSearch =>
    (text, signal) =>
      new Promise((resolve, reject) => {
        answers.set(`${name}:${text}`, {
          found: (...names) => resolve(names.map(command)),
          fail: () => reject(new Error("It failed.")),
        });
        signals.set(`${name}:${text}`, signal);
      });
  const searches = [search("a"), search("b")];
  const commands = [command("Review access"), command("New question")];

  beforeEach(() => {
    answers = new Map();
    signals = new Map();
    chosen = [];
  });

  function palette() {
    holdClock();
    render(<CommandPalette open onOpenChange={() => {}} commands={commands} searches={searches} />);
    const field = screen.getByRole("combobox", { name: "Search and commands" });
    const answer = async (of: string, ...names: string[]) => {
      answers.get(of)?.found(...names);
      await landed();
    };
    return {
      field,
      answer,
      press: (key: string) => fireEvent.keyDown(field, { key }),
      marked: () => {
        const id = field.getAttribute("aria-activedescendant");
        return id === null ? null : document.getElementById(id)?.textContent;
      },
    };
  }

  /** Types "re" with both searches answered and typing at rest. */
  async function rested(page: ReturnType<typeof palette>) {
    type(page.field, "re");
    await page.answer("a:re", "Revenue", "Regions");
    await page.answer("b:re", "returns");
    await pass(PALETTE_REST);
  }

  it("asks at once after a rest, and otherwise once typing rests", async () => {
    const page = palette();
    type(page.field, "r");
    expect(answers.size).toBe(0);
    await pass(PALETTE_REST);
    await page.answer("a:r", "Revenue");
    type(page.field, "re");
    // One of the two has not answered.
    expect([...answers.keys()]).toEqual(["a:r", "b:r"]);
    await pass(PALETTE_REST);
    await page.answer("a:re", "Revenue");
    await page.answer("b:re");
    type(page.field, "rev");
    expect([...answers.keys()]).toEqual(["a:r", "b:r", "a:re", "b:re", "a:rev", "b:rev"]);
    type(page.field, "reve");
    expect(answers.has("a:reve")).toBe(false);
    await pass(PALETTE_REST);
    expect(answers.has("a:reve")).toBe(true);
  });

  it("asks a slow server no more for words changed and changed back", async () => {
    const page = palette();
    await rested(page);
    type(page.field, "reg");
    answers.clear();
    for (let time = 0; time < 4; time++) {
      type(page.field, "re");
      await pass(10);
      type(page.field, "reg");
      await pass(10);
    }
    expect(answers.size).toBe(0);
  });

  it("runs a command that matches before the answer, and leaves it marked as results come", async () => {
    const page = palette();
    await rested(page);
    type(page.field, "rev");
    expect(page.marked()).toBe("Review access");
    page.press("ArrowDown");
    page.press("Enter");
    expect(chosen).toEqual(["Review access"]);
    await page.answer("a:rev", "Revenue");
    expect(page.marked()).toBe("Review access");
    page.press("ArrowUp");
    expect(page.marked()).toBe("Revenue");
  });

  it("runs nothing before the answer where no command matches, then marks the first found", async () => {
    const page = palette();
    await rested(page);
    type(page.field, "reg");
    expect(page.marked()).toBeNull();
    page.press("ArrowDown");
    page.press("Enter");
    expect(chosen).toEqual([]);
    await page.answer("a:reg", "Aggregates", "Regions");
    expect(page.marked()).toBe("Aggregates");
    page.press("Enter");
    expect(chosen).toEqual(["Aggregates"]);
  });

  it("ends the searches for words that changed", async () => {
    const page = palette();
    await rested(page);
    type(page.field, "rev");
    expect(signals.get("a:rev")?.aborted).toBe(false);
    type(page.field, "reve");
    expect(signals.get("a:rev")?.aborted).toBe(true);
    // Its answer all the same is nobody's.
    await page.answer("a:rev", "Revenue");
    expect(screen.queryByText("Revenue")).toBeNull();
  });

  it.each([
    ["a failure", () => answers.get("a:reg")?.fail(), "It failed."],
    ["that nothing matches", () => answers.get("a:reg")?.found(), "Nothing matches “reg”."],
  ])("tells %s that came late in the pause once it has stood", async (_, end, words) => {
    const page = palette();
    await rested(page);
    type(page.field, "reg");
    await pass(110);
    end();
    await page.answer("b:reg");
    expect(screen.getByText(words)).toBeTruthy();
    await pass(PALETTE_REST - 110);
    expect(told()).toEqual([]);
    await pass(TOLD - PALETTE_REST + 110);
    expect(told()).toEqual([words]);
  });

  it("never tells what did not last", async () => {
    const page = palette();
    await rested(page);
    const heard = new Set<string>();
    const watch = new MutationObserver(() => {
      for (const words of told()) heard.add(words);
    });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    onTestFinished(() => watch.disconnect());
    // Asked at once, answered with nothing, and typed on before typing rests: one search to tell.
    type(page.field, "rex");
    await page.answer("a:rex");
    await page.answer("b:rex");
    type(page.field, "rexx");
    await pass(PALETTE_REST);
    await page.answer("a:rexx");
    await page.answer("b:rexx");
    await pass(TOLD);
    expect([...heard]).toEqual(["Nothing matches “rexx”."]);
  });

  it("asks one that failed again on Retry, and marks what it finds", async () => {
    const page = palette();
    await rested(page);
    type(page.field, "reg");
    await page.answer("b:reg", "region");
    answers.get("a:reg")?.fail();
    await landed();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await page.answer("a:reg", "Regions");
    expect(page.marked()).toBe("region");
    expect(screen.getByText("Regions")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
