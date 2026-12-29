import type { Question } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A question in the trash says so on its page, and is taken out of it
 * there, by whoever may: once, over the revision the page read, and a
 * refusal shows what the server has.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b001";
const IN_THE_TRASH = "This question is in the trash.";

/** The question, in the trash since revision 2, for someone who may restore it unless said otherwise. */
function trashed(restore = true) {
  const api = new FakeQuestionApi();
  const question: Question = {
    ...savedQuestion(ID, "Every order", ordersQuery()),
    archived: true,
    revision: 2,
    actions: { rename: false, edit: false, move: false, trash: false, restore, delete: false },
  };
  api.questions.set(ID, question);
  return api;
}

const notice = async () => (await screen.findByText(IN_THE_TRASH)).closest("[role=note]");

describe("a question in the trash", () => {
  useBoxes(1200, 800);

  it("is restored where it says it is in the trash, sent once however often it is pressed", async () => {
    const user = userEvent.setup();
    const api = trashed();
    openQuestion(api, `/question/${ID}`);
    const held = api.wire.hold("POST", /\/restore$/);
    const button = within((await notice()) as HTMLElement).getByRole("button", { name: "Restore" });
    await user.click(button);
    await waitFor(() => expect(held.count()).toBe(1));
    await user.click(button);
    expect(button.getAttribute("aria-busy")).toBe("true");
    held.release();
    expect(await screen.findByText("Restored “Every order”")).toBeDefined();
    await waitFor(() => expect(screen.queryByText(IN_THE_TRASH)).toBeNull());
    expect(api.callsTo("POST", /\/restore$/).map((call) => call.body)).toEqual([{ revision: 2 }]);
    expect(api.questions.get(ID)?.archived).toBe(false);
    // What may be done to it is what the answer says: it can be put back.
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("menuitem", { name: "Move to trash" })).toBeDefined();
  });

  it("says a refusal, and shows the question as the server has it", async () => {
    const user = userEvent.setup();
    const api = trashed();
    openQuestion(api, `/question/${ID}`);
    const button = within((await notice()) as HTMLElement).getByRole("button", { name: "Restore" });
    // The page has its answer: one that came later would say the question changed, and be read again.
    await screen.findByText(/^Ran /);
    // Someone else took it out of the trash meanwhile.
    api.questions.set(ID, {
      ...savedQuestion(ID, "Every order", ordersQuery()),
      revision: 3,
    });
    await user.click(button);
    expect(await screen.findByText("Novi could not restore it")).toBeDefined();
    expect(screen.getByText("Someone changed this question since you opened it.")).toBeDefined();
    await waitFor(() => expect(screen.queryByText(IN_THE_TRASH)).toBeNull());
    expect(api.questions.get(ID)?.revision).toBe(3);
  });

  it("offers nothing to someone who may not", async () => {
    openQuestion(trashed(false), `/question/${ID}`);
    expect(within((await notice()) as HTMLElement).queryByRole("button")).toBeNull();
  });
});
