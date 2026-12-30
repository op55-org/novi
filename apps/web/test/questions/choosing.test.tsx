import type { Question, StructuredQuery } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changedRows } from "../conflict.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { pickCollection, pressReady } from "../pick.ts";
import { toastSaying } from "../toast.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { openLimit, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, OTHER_COLLECTION_ID, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A save of a question someone else saved first is refused, and the page
 * asks whose changes stay, as the dashboards and collections do: what
 * they changed, by the page's own labels; what the person changed, in the
 * line above; keep mine on top of theirs (what I changed replaces theirs,
 * what only they changed stays theirs), or take theirs (mine is dropped).
 * The draft stays until the person chooses, through a reload. A save that
 * came from a dialog asks in that dialog's place.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b901";
const ASKED = "Someone else saved this question";
type User = ReturnType<typeof userEvent.setup>;

const counted: StructuredQuery = {
  ...ordersQuery(),
  stages: [{ aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }] }],
};
const limited = (limit: number): StructuredQuery => ({
  ...counted,
  stages: [{ ...counted.stages[0], limit }],
});

/** The question's answer: one number. */
const counting = (orders: number) =>
  resultOf([column("count", "Count", "aggregation", "integer")], [[orders]]);

function shop() {
  const api = new FakeQuestionApi();
  api.questions.set(ID, savedQuestion(ID, "Order count", counted));
  api.answer = () => counting(42);
  return api;
}

const saved = (api: FakeQuestionApi) => api.questions.get(ID) as Question;

/**
 * Opens the question and waits for its answer. The answer says which
 * revision ran, so someone else's save made before it arrives would be
 * read, and the person's save would not meet it.
 */
async function open(api: FakeQuestionApi) {
  const tab = openQuestion(api, `/question/${ID}`);
  await screen.findByText("42");
  return tab;
}

/** What someone else changes, each one property, as the server then has it. */
const THEIRS = {
  name: { change: { name: "Order count (theirs)" }, label: "Name" },
  description: { change: { description: "Counted by them" }, label: "Description" },
  query: { change: { query: limited(5) }, label: "What it asks" },
  visualization: {
    change: { visualization: { type: "table", settings: {} } },
    label: "How it is drawn",
  },
} as const satisfies Record<string, { change: Partial<Question>; label: string }>;

/** What the person changes, how, and what the server has once it is saved. */
const MINE = {
  query: {
    words: "what it asks",
    make: async (user: User) => {
      const editor = await openLimit(user);
      await user.click(within(editor).getByRole("button", { name: "10 rows" }));
      await screen.findByRole("button", { name: "Save changes" });
    },
    saved: (question: Question) => question.query,
    value: limited(10) as unknown,
  },
  visualization: {
    words: "how it is drawn",
    make: async (user: User) => {
      await user.click(await screen.findByRole("button", { name: /^Visualization: / }));
      const picker = await screen.findByRole("complementary", { name: "Visualizations" });
      await user.click(within(picker).getByRole("button", { name: /^Number/ }));
      await screen.findByRole("button", { name: "Save changes" });
    },
    saved: (question: Question) => question.visualization.type,
    value: "number" as unknown,
  },
  name: {
    words: "the name",
    make: async (user: User) => {
      const title = await screen.findByRole("textbox", { name: "Question name" });
      await user.clear(title);
      await user.type(title, "Mine");
    },
    saved: (question: Question) => question.name,
    value: "Mine" as unknown,
  },
} as const;

/** What a property of theirs is on the server. */
const theirValue = (part: keyof typeof THEIRS, question: Question): unknown =>
  part === "name"
    ? question.name
    : part === "description"
      ? question.description
      : part === "query"
        ? question.query
        : question.visualization.type;
const theirOwn = (part: keyof typeof THEIRS): unknown =>
  part === "visualization" ? "table" : Object.values(THEIRS[part].change)[0];
const sameProperty = (mine: keyof typeof MINE, theirs: keyof typeof THEIRS) =>
  (mine as string) === (theirs as string);
/** What the choice lists of theirs: a name or description with the person's value and theirs. */
const listed = (mine: keyof typeof MINE, theirs: keyof typeof THEIRS) =>
  theirs === "name"
    ? {
        label: "Name",
        yours: mine === "name" ? "Mine" : "Order count",
        theirs: "Order count (theirs)",
      }
    : theirs === "description"
      ? { label: "Description", yours: "Empty", theirs: "Counted by them" }
      : { label: THEIRS[theirs].label };

/** Sends the person's save, which meets theirs: Save changes, or Enter in the name. */
async function save(user: User, mine: keyof typeof MINE) {
  if (mine === "name") await user.keyboard("{Enter}");
  else await user.click(screen.getByRole("button", { name: "Save changes" }));
}

async function asked() {
  return screen.findByRole("dialog", { name: ASKED });
}

type Pair = readonly [mine: keyof typeof MINE, theirs: keyof typeof THEIRS];
/** Each part of the person's, beside the same part of theirs and beside others: each part of theirs once at least. */
const KEPT: readonly Pair[] = [
  ["query", "query"],
  ["query", "visualization"],
  ["query", "name"],
  ["visualization", "visualization"],
  ["visualization", "query"],
  ["name", "name"],
  ["name", "description"],
];
/** A draft of each part dropped, and a name typed in place, which is not in the draft. */
const DROPPED: readonly Pair[] = [
  ["query", "query"],
  ["visualization", "description"],
  ["name", "name"],
];

describe("someone else saved the question first", () => {
  useBoxes(1200, 800);

  it.each(KEPT)(
    "I changed %s, they changed %s: asked, and mine on top of theirs",
    async (mine, theirs) => {
      const api = shop();
      await open(api);
      const user = userEvent.setup();
      await MINE[mine].make(user);
      api.saveAsSomeoneElse(ID, THEIRS[theirs].change);
      await save(user, mine);

      const dialog = await asked();
      expect(changedRows(dialog)).toEqual([listed(mine, theirs)]);
      expect(dialog.textContent).toContain(
        `Your changes to ${MINE[mine].words} are not saved yet.`,
      );
      await user.click(
        within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
      );
      await waitFor(() => expect(screen.queryByRole("dialog", { name: ASKED })).toBeNull());

      // The draft is on top of theirs; a draft is looked over and saved again, a name is sent again.
      if (mine !== "name") {
        if (sameProperty(mine, theirs)) {
          expect(
            await screen.findByText(`Yours replaced their changes to ${MINE[mine].words}`),
          ).toBeDefined();
        }
        await user.click(await screen.findByRole("button", { name: "Save changes" }));
        expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
      } else expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
      await waitFor(() => expect(saved(api).revision).toBe(3));
      expect(api.updates.at(-1)).toMatchObject({ revision: 2 });
      expect(MINE[mine].saved(saved(api))).toEqual(MINE[mine].value);
      if (!sameProperty(mine, theirs))
        expect(theirValue(theirs, saved(api))).toEqual(theirOwn(theirs));
      expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    },
  );

  it.each(DROPPED)(
    "I changed %s, they changed %s: taking theirs drops mine",
    async (mine, theirs) => {
      const api = shop();
      await open(api);
      const user = userEvent.setup();
      await MINE[mine].make(user);
      api.saveAsSomeoneElse(ID, THEIRS[theirs].change);
      await save(user, mine);

      const dialog = await asked();
      await user.click(within(dialog).getByRole("button", { name: "Discard my changes" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: ASKED })).toBeNull());
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull(),
      );
      expect(screen.getByRole("textbox", { name: "Question name" })).toHaveProperty(
        "value",
        saved(api).name,
      );
      if (mine === "query")
        expect(screen.queryByRole("button", { name: /^Row limit: .*10/ })).toBeNull();
      // Nothing more was saved: theirs stands as they saved it.
      await act(() => new Promise((done) => setTimeout(done, 50)));
      expect(saved(api).revision).toBe(2);
      expect(theirValue(theirs, saved(api))).toEqual(theirOwn(theirs));
      expect(api.updates).toHaveLength(1);
    },
  );
});

describe("two saves in turn, both refused", () => {
  useBoxes(1200, 800);

  it("asks about each in turn, and neither is left on its way", async () => {
    const api = shop();
    await open(api);
    const user = userEvent.setup();
    await MINE.query.make(user);
    api.saveAsSomeoneElse(ID, THEIRS.description.change);

    // A rename, held; Save changes waits its turn behind it.
    const changes = api.wire.hold("PATCH", new RegExp(`/api/v1/questions/${ID}$`));
    await MINE.name.make(user);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(changes.count()).toBe(1));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    changes.end();

    // The rename's choice first; the save's after it.
    const first = await asked();
    expect(first.textContent).toContain("Your changes to the name are not saved yet.");
    await user.click(
      within(first).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    const second = await waitFor(() => {
      const dialog = screen.getByRole("dialog", { name: ASKED });
      expect(dialog.textContent).toContain("Your changes to what it asks are not saved yet.");
      return dialog;
    });
    await user.click(
      within(second).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();

    // The name field is no longer on its way, and every change stands.
    const title = screen.getByRole("textbox", { name: "Question name" });
    expect(title.getAttribute("aria-busy")).toBeNull();
    expect(saved(api)).toMatchObject({
      name: "Mine",
      description: "Counted by them",
      query: limited(10),
    });
  });
});

describe("where the choice starts", () => {
  useBoxes(1200, 800);

  it("on keeping mine, over the page and in a dialog's place: Enter alone never discards", async () => {
    const api = shop();
    await open(api);
    const user = userEvent.setup();
    await MINE.query.make(user);
    api.saveAsSomeoneElse(ID, THEIRS.visualization.change);
    await save(user, "query");
    const dialog = await asked();
    const keep = within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: ASKED })).toBeNull());
    expect(screen.getByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDefined();

    // In the move dialog's place too.
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const move = await screen.findByRole("dialog", { name: /^Move “/ });
    await user.click(await within(move).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    api.saveAsSomeoneElse(ID, THEIRS.description.change);
    await user.click(within(move).getByRole("button", { name: "Move" }));
    const inPlace = await asked();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(inPlace).getByRole("button", { name: "Keep my changes on top of theirs" }),
      ),
    );
  });
});

describe("three saves in turn, the second refused", () => {
  useBoxes(1200, 800);

  it("does the first, asks about the second and then the third, and leaves none on its way", async () => {
    const api = shop();
    await open(api);
    const user = userEvent.setup();
    await MINE.query.make(user);

    // The first, a rename, held.
    const changes = api.wire.hold("PATCH", new RegExp(`/api/v1/questions/${ID}$`));
    await MINE.name.make(user);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(changes.count()).toBe(1));
    // The second, Save changes, meets a save someone made while the first was on its way.
    api.wire.interrupt("PATCH", new RegExp(`/api/v1/questions/${ID}$`), () => {
      api.saveAsSomeoneElse(ID, THEIRS.description.change);
      return refuse(409, "conflict", "Someone saved this question after you opened it.");
    });
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    // The third, a move, waits behind both.
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const move = await screen.findByRole("dialog", { name: /^Move “/ });
    await user.click(await within(move).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    await user.click(within(move).getByRole("button", { name: "Move" }));
    changes.end();

    // The first is done.
    expect(await screen.findByText(toastSaying("Renamed"))).toBeDefined();
    // The second is asked about first.
    const second = await waitFor(() => {
      const dialog = screen.getByRole("dialog", { name: ASKED });
      expect(dialog.textContent).toContain("Your changes to what it asks are not saved yet.");
      return dialog;
    });
    await user.click(
      within(second).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    // Then the third, the move, refused as well: it was asked from before their save.
    const third = await waitFor(() => {
      const dialog = screen.getByRole("dialog", { name: ASKED });
      expect(dialog).not.toBe(second);
      return dialog;
    });
    await user.click(
      within(third).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(api.questions.get(ID)?.collectionId).toBe(OTHER_COLLECTION_ID));
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(toastSaying("Saved"))).toBeDefined();
    expect(saved(api)).toMatchObject({
      name: "Mine",
      description: "Counted by them",
      query: limited(10),
      collectionId: OTHER_COLLECTION_ID,
    });
    expect(
      screen.getByRole("textbox", { name: "Question name" }).getAttribute("aria-busy"),
    ).toBeNull();
  });
});

describe("the choice put aside", () => {
  useBoxes(1200, 800);

  it("leaves the draft on its revision through a reload, and asks again knowing what each changed", async () => {
    const api = shop();
    const tab = await open(api);
    const user = userEvent.setup();
    await MINE.query.make(user);
    api.saveAsSomeoneElse(ID, THEIRS.visualization.change);
    await save(user, "query");
    const dialog = await asked();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: ASKED })).toBeNull());
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDefined();

    // The tab is reloaded: the draft is there, on the revision it was started from.
    const address = tab.app.location().href;
    tab.unmount();
    openQuestion(api, address, { reload: true });
    await screen.findByRole("button", { name: /^Row limit: .*10/ });
    await save(user, "query");
    const again = await asked();
    expect(api.updates.at(-1)).toMatchObject({ revision: 1 });
    expect(changedRows(again)).toEqual([{ label: "How it is drawn" }]);
    await user.click(
      within(again).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved(api).revision).toBe(3));
    expect(saved(api).query).toEqual(limited(10));
    expect(saved(api).visualization.type).toBe("table");
  });

  it("brings my draft back with Undo after taking theirs", async () => {
    const api = shop();
    await open(api);
    const user = userEvent.setup();
    await MINE.query.make(user);
    api.saveAsSomeoneElse(ID, THEIRS.query.change);
    await save(user, "query");
    await user.click(within(await asked()).getByRole("button", { name: "Discard my changes" }));
    await screen.findByRole("button", { name: /^Row limit: .*5/ });
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: /^Row limit: .*10/ })).toBeDefined();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDefined();
  });
});

describe("a save from a dialog someone else got ahead of", () => {
  useBoxes(1200, 800);

  async function openMove(user: User) {
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move" }));
    const dialog = await screen.findByRole("dialog", { name: "Move “Order count”" });
    await user.click(await within(dialog).findByRole("button", { name: /Move to/ }));
    await pickCollection(user, ["Sales"]);
    await pressReady(user, dialog, "Move");
  }

  it("asks in the move dialog's place, and keeping mine moves it on top of theirs", async () => {
    const api = shop();
    await open(api);
    api.saveAsSomeoneElse(ID, THEIRS.description.change);
    const user = userEvent.setup();
    await openMove(user);

    const dialog = await asked();
    // One frame: the choice, and nothing of the move beneath it.
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(dialog).queryByRole("button", { name: "Move" })).toBeNull();
    expect(changedRows(dialog)).toEqual([
      { label: "Description", yours: "Empty", theirs: "Counted by them" },
    ]);
    expect(dialog.textContent).toContain("Your changes to where it is are not saved yet.");
    await user.click(
      within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(await screen.findByText("Moved")).toBeDefined();
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));
    expect(saved(api)).toMatchObject({
      collectionId: OTHER_COLLECTION_ID,
      description: "Counted by them",
      revision: 3,
    });
  });

  it("taking theirs closes it without moving; putting the choice aside brings the move back", async () => {
    const api = shop();
    await open(api);
    api.saveAsSomeoneElse(ID, THEIRS.name.change);
    api.answer = () => counting(43);
    const user = userEvent.setup();
    await openMove(user);
    await asked();
    await user.keyboard("{Escape}");
    // Their name, read with their save, is the one the dialog names.
    const move = await screen.findByRole("dialog", { name: "Move “Order count (theirs)”" });
    expect(within(move).queryByRole("alert")).toBeNull();
    // The page ran their version, and has its answer before anyone saves again (as in `open`).
    await screen.findByText("43");

    // Again, on the version last read: someone saves once more, and this time theirs is taken.
    api.saveAsSomeoneElse(ID, THEIRS.description.change);
    await pressReady(user, move, "Move");
    await user.click(within(await asked()).getByRole("button", { name: "Discard my changes" }));
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));
    expect(saved(api)).toMatchObject({ collectionId: savedQuestion(ID, "", counted).collectionId });
    expect(screen.queryByText("Moved")).toBeNull();
  });

  it("asks in place of the trash's confirmation, and keeping mine puts it in the trash", async () => {
    const api = shop();
    const tab = await open(api);
    api.saveAsSomeoneElse(ID, THEIRS.query.change);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Move to trash" }),
    );

    const dialog = await asked();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(changedRows(dialog)).toEqual([{ label: "What it asks" }]);
    await user.click(
      within(dialog).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    expect(await screen.findByText("Moved to the trash")).toBeDefined();
    await waitFor(() => expect(tab.app.location().pathname).toMatch(/^\/collection\//));
    expect(saved(api)).toMatchObject({ archived: true, query: limited(5) });
  });
});
