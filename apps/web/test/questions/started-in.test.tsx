import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetRecentTables } from "../../src/features/questions/recent.ts";
import { pickCollection } from "../pick.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { COLLECTION_ID, FakeQuestionApi, OTHER_COLLECTION_ID, openQuestion } from "./harness.tsx";

/**
 * A question started in a collection offers to be saved there, whatever
 * data is chosen for it on the way; the collection is only offered to
 * someone who may add to it, since an address can name any.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  forgetRecentTables();
});

const IN_SALES = `/question/new?collection=${OTHER_COLLECTION_ID}`;

/** Starts a question on Orders and opens its save dialog; gives the dialog. */
async function toSave(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("option", { name: /^Orders/ }));
  await screen.findByRole("button", { name: "Data: Orders" });
  await user.click(await screen.findByRole("button", { name: "Save" }));
  return screen.findByRole("dialog", { name: "Save question" });
}

const place = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: /Where it goes/ });

describe("a question started in a collection", () => {
  useBoxes(1200, 800);

  it("offers to save there, and is saved there", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    const tab = openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    await waitFor(() => expect(place(dialog).textContent).toContain("Sales"));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(OTHER_COLLECTION_ID);
    // The saved question's own address says nothing of where it was started.
    await waitFor(() => expect(tab.router.state.location.pathname).toMatch(/^\/question\/0193b/));
    expect(tab.router.state.location.search).not.toHaveProperty("collection");
  });

  it("still offers it after starting over with other data", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    const tab = openQuestion(api, IN_SALES);
    await user.click(await screen.findByRole("option", { name: /^Customers/ }));
    await user.click(await screen.findByRole("button", { name: "Data: Customers" }));
    await user.click(await screen.findByRole("button", { name: "Start over with other data" }));
    await screen.findByRole("heading", { name: "New question" });
    expect(tab.router.state.location.search).toMatchObject({ collection: OTHER_COLLECTION_ID });
    const dialog = await toSave(user);
    await waitFor(() => expect(place(dialog).textContent).toContain("Sales"));
  });

  it("takes another collection the person picks", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    await waitFor(() => expect(place(dialog).textContent).toContain("Sales"));
    await user.click(place(dialog));
    await pickCollection(user, ["My items"]);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(COLLECTION_ID);
  });

  it("keeps what was typed when the server says late that the person may add there", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    const held = api.wire.hold("GET", new RegExp(`/collections/${OTHER_COLLECTION_ID}$`));
    openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Every order");
    await user.type(within(dialog).getByRole("textbox", { name: /^Description/ }), "All of them");
    // Nowhere yet, rather than one place and then another; nothing is sent meanwhile.
    expect(place(dialog).textContent).toBe("Choose a collection");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(api.created).toEqual([]);
    held.release();
    await waitFor(() => expect(place(dialog).textContent).toContain("Sales"));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).toMatchObject({
      name: "Every order",
      description: "All of them",
      collectionId: OTHER_COLLECTION_ID,
    });
  });

  it.each(["the person may only look at", "that is not there for them"])(
    "offers the person's own in place of a collection %s",
    async (which) => {
      const user = userEvent.setup();
      const api = new FakeQuestionApi();
      api.collections = api.collections.flatMap((node) => {
        if (node.id !== OTHER_COLLECTION_ID) return [node];
        return which === "that is not there for them" ? [] : [{ ...node, canEdit: false }];
      });
      openQuestion(api, IN_SALES);
      const dialog = await toSave(user);
      await waitFor(() =>
        expect(
          api.callsTo("GET", new RegExp(`/collections/${OTHER_COLLECTION_ID}$`)),
        ).not.toHaveLength(0),
      );
      await waitFor(() => expect(place(dialog).textContent).toContain("My items"));
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(api.created).toHaveLength(1));
      expect(api.created[0]?.collectionId).toBe(COLLECTION_ID);
    },
  );
});

/** The list of collections, which the picker's tree is made of. */
const THE_LIST = /^\/api\/v1\/collections$/;
/** Each collection's own read. */
const ITS_OWN = /^\/api\/v1\/collections\/[^/]+$/;

const REFUSED = () => refuse(403, "forbidden", "You do not have access to that.");
const RESTARTING = () => refuse(503, "unavailable", "Novi's server is restarting. Try again.");

/**
 * Where a question goes decides who can open it, so a save acts only on a
 * place the dialog shows: its name, and who can open what is in it. Two
 * reads can say those, the list and the collection's own, and each may
 * fail without the other.
 */
describe("where a question goes, when a read of the collections fails", () => {
  useBoxes(1200, 800);

  it.each([
    ["is refused", REFUSED],
    ["gets no answer", RESTARTING],
  ])("shows the place its own read confirmed when the list %s, and saves there", async (_, why) => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    api.wire.failWhile("GET", THE_LIST, why);
    openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    await waitFor(() => expect(place(dialog).textContent).toBe("Sales, Everyone"));
    // What cannot be done is choose another: said where the choices would be, with Retry.
    await user.click(place(dialog));
    const choices = await screen.findByRole("dialog", { name: "Collections" });
    expect(await within(choices).findByText("Novi could not load the collections.")).toBeTruthy();
    expect(place(dialog).textContent).toBe("Sales, Everyone");
    await user.keyboard("{Escape}");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(OTHER_COLLECTION_ID);
  });

  it("reads the list again from the choices, and takes another collection", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    const recover = api.wire.failWhile("GET", THE_LIST, REFUSED);
    openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    await waitFor(() => expect(place(dialog).textContent).toBe("Sales, Everyone"));
    await user.click(place(dialog));
    const choices = await screen.findByRole("dialog", { name: "Collections" });
    const retry = await within(choices).findByRole("button", { name: "Retry" });
    recover();
    await user.click(retry);
    await pickCollection(user, ["My items"]);
    expect(place(dialog).textContent).toBe("My items, You and admins");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(COLLECTION_ID);
  });

  it("offers the person's own, as the list shows it, when the place's own read fails", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    api.wire.failWhile("GET", ITS_OWN, REFUSED);
    openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    await waitFor(() => expect(place(dialog).textContent).toBe("My items, You and admins"));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(COLLECTION_ID);
  });

  it("saves nowhere while neither says where, by the button or by Enter, until one does", async () => {
    const user = userEvent.setup();
    const api = new FakeQuestionApi();
    const listAgain = api.wire.failWhile("GET", THE_LIST, REFUSED);
    api.wire.failWhile("GET", ITS_OWN, REFUSED);
    openQuestion(api, IN_SALES);
    const dialog = await toSave(user);
    await waitFor(() =>
      expect(place(dialog).textContent).toBe("Novi could not load the collections."),
    );
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "{Enter}");
    expect(await within(dialog).findByText("Choose where the question goes.")).toBeTruthy();
    expect(api.callsTo("POST", /\/questions$/)).toEqual([]);

    listAgain();
    await user.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(place(dialog).textContent).toBe("My items, You and admins"));
    expect(within(dialog).queryByText("Choose where the question goes.")).toBeNull();
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "{Enter}");
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(COLLECTION_ID);
  });
});
