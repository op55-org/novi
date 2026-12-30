import { NoviError } from "@novi/core";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ReactNode, StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type FormSave,
  LeaveDialog,
  useFormSave,
  useOneAtATime,
  useSaveMutation,
  useSubmit,
} from "../../src/app/saving.tsx";
import { ToastProvider } from "../../src/ui/index.ts";
import { toastSaying } from "../toast.ts";

afterEach(() => {
  onlineManager.setOnline(true);
});

it("a submit callback kept by a dialog cannot start a request after its screen closes", async () => {
  const screen = renderHook(useSubmit);
  const { run } = screen.result.current;
  screen.unmount();
  const send = vi.fn(async () => "saved");
  await run(send, { done: vi.fn() });
  expect(send).not.toHaveBeenCalled();
});

describe("a submission whose dialog was closed", () => {
  function sent() {
    const { result } = renderHook(useSubmit);
    const answer = heldAnswer();
    const [done, left] = [vi.fn(), vi.fn()];
    let signal: AbortSignal | undefined;
    act(() => {
      const work = (attempt: { signal: AbortSignal }) => {
        signal = attempt.signal;
        return answer.promise;
      };
      void result.current.run(work, { done, left });
    });
    act(() => result.current.end());
    return { result, answer, done, left, stopped: () => signal?.reason as Error };
  }

  it("says once how it ended, and shows nothing in the form", async () => {
    const taken = new NoviError("conflict", "“Sales” is taken.");
    const made = sent();
    await act(async () => made.answer.resolve("Sales"));
    expect(made.left.mock.calls).toEqual([[{ result: "Sales" }]]);
    const not = sent();
    await act(async () => not.answer.reject(taken));
    expect(not.left.mock.calls).toEqual([[{ error: taken }]]);
    for (const each of [made, not]) {
      expect(each.done).not.toHaveBeenCalled();
      expect(each.result.current).toMatchObject({ busy: false, error: null });
    }
  });

  it("says nothing of a request that closing stopped", async () => {
    const { answer, left, done, stopped } = sent();
    await act(async () => answer.reject(stopped()));
    expect(left).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });
});

it("a per-item save cannot start from a callback kept past the life of its row", async () => {
  const row = renderHook(() => useOneAtATime<string>());
  const { run } = row.result.current;
  row.unmount();
  const send = vi.fn(async () => "saved");
  await run("item", send);
  expect(send).not.toHaveBeenCalled();
});

/** An answer the test gives when it chooses. */
function heldAnswer() {
  let resolve: (saved: string) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** A button that saves `name` for `target`, with every request held until the test answers it. */
function saver() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const requests: { name: string; answer: ReturnType<typeof heldAnswer> }[] = [];
  const said: string[] = [];
  /** What is told of a save whose thing left the screen before its answer. */
  const left: string[] = [];
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StrictMode, null, createElement(QueryClientProvider, { client }, children));
  const button = renderHook(
    ({ target, name }: { target: string; name: string }) =>
      useSaveMutation({
        target,
        mutationFn: () => {
          const answer = heldAnswer();
          requests.push({ name, answer });
          return answer.promise;
        },
        onSuccess: (saved: string) => said.push(`${name} saved as ${saved}`),
        onError: (error) => said.push(`${name} failed: ${error.message}`),
        onLeft: (end) =>
          left.push(
            "result" in end ? `${name} was saved as ${end.result}` : `${name} was not saved`,
          ),
      }),
    { initialProps: { target: "a", name: "A" }, wrapper },
  );
  const reconnect = async () => {
    await act(async () => {
      onlineManager.setOnline(true);
      await client.resumePausedMutations();
    });
    await waitFor(() => expect(client.isMutating()).toBe(0));
  };
  return { client, requests, said, left, button, reconnect };
}

describe("a save waiting for a connection", () => {
  it("sends what was asked for, whatever the screen holds when it goes out", async () => {
    const { client, requests, said, button } = saver();
    onlineManager.setOnline(false);
    act(() => button.result.current.mutate());
    await waitFor(() => expect(button.result.current.isPaused).toBe(true));
    expect(button.result.current).toMatchObject({ isPending: true, isSent: false });
    button.rerender({ target: "a", name: "B" });
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(requests.map(({ name }) => name)).toEqual(["A"]));
    await waitFor(() => expect(button.result.current.isSent).toBe(true));
    await act(async () => requests[0]?.answer.resolve("a1"));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(said).toEqual(["A saved as a1"]);
  });

  it("is never sent once the screen is left", async () => {
    const { requests, said, button, reconnect } = saver();
    onlineManager.setOnline(false);
    act(() => button.result.current.mutate());
    await waitFor(() => expect(button.result.current.isPaused).toBe(true));
    button.unmount();
    await reconnect();
    expect(requests).toEqual([]);
    expect(said).toEqual([]);
  });

  it("is never sent once its button is another thing's, nor shown on either", async () => {
    const { requests, said, left, button, reconnect } = saver();
    onlineManager.setOnline(false);
    act(() => button.result.current.mutate());
    await waitFor(() => expect(button.result.current.isPaused).toBe(true));
    button.rerender({ target: "b", name: "B" });
    expect(button.result.current).toMatchObject({ isPending: false, isPaused: false });
    button.rerender({ target: "a", name: "A" });
    expect(button.result.current).toMatchObject({ isPending: false, isPaused: false });
    await reconnect();
    expect(requests).toEqual([]);
    expect(said).toEqual([]);
    expect(left).toEqual([]);
  });
});

describe("a save answered after its thing left the screen", () => {
  it.each(["saved", "failed"] as const)("does nothing there but read again: %s", async (end) => {
    const { client, requests, said, left, button } = saver();
    client.setQueryData(["things"], "as it was read");
    client.setQueryData(["run", "a card"], "a costly answer");
    act(() => button.result.current.mutate());
    await waitFor(() => expect(requests).toHaveLength(1));
    button.rerender({ target: "b", name: "B" });
    expect(button.result.current).toMatchObject({ isPending: false, isSent: false });
    await act(async () => {
      if (end === "saved") requests[0]?.answer.resolve("a1");
      else requests[0]?.answer.reject(new Error("The connection was lost."));
    });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(said).toEqual([]);
    expect(left).toEqual([end === "saved" ? "A was saved as a1" : "A was not saved"]);
    expect(button.result.current).toMatchObject({ isError: false, error: null });
    expect(client.getQueryState(["things"])?.isInvalidated).toBe(true);
    expect(client.getQueryState(["run", "a card"])?.isInvalidated).toBe(false);

    // The next one is the new thing's own.
    act(() => button.result.current.mutate());
    await waitFor(() => expect(requests.map(({ name }) => name)).toEqual(["A", "B"]));
    await act(async () => requests[1]?.answer.resolve("b1"));
    await waitFor(() => expect(said).toEqual(["B saved as b1"]));
  });
});

it("ended as the person chose to leave, its answer does nothing, and the next one is a save again", async () => {
  const { client, requests, said, button } = saver();
  act(() => button.result.current.mutate());
  await waitFor(() => expect(requests).toHaveLength(1));
  act(() => button.result.current.end());
  await act(async () => requests[0]?.answer.resolve("a1"));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(said).toEqual([]);
  expect(button.result.current).toMatchObject({ isPending: false, isSent: false });
  // The page they chose never came: this one goes on.
  act(() => button.result.current.mutate());
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => requests[1]?.answer.resolve("a2"));
  await waitFor(() => expect(said).toEqual(["A saved as a2"]));
});

it("a failed save's error is of its thing alone", async () => {
  const { requests, said, button } = saver();
  act(() => button.result.current.mutate());
  await waitFor(() => expect(requests).toHaveLength(1));
  await act(async () => requests[0]?.answer.reject(new Error("Not now.")));
  await waitFor(() => expect(button.result.current.error?.message).toBe("Not now."));
  expect(said).toEqual(["A failed: Not now."]);
  button.rerender({ target: "b", name: "B" });
  expect(button.result.current).toMatchObject({ isError: false, error: null });
  button.rerender({ target: "a", name: "A" });
  expect(button.result.current).toMatchObject({ isError: false, error: null });
});

describe("a form's save", () => {
  const refused = new NoviError("invalid-request", "“Sales” is taken.");
  const lost = new Error("Novi's server could not be reached.");

  /** A form on a page of the app, saving with every request held until the test answers it. */
  function page(failed: () => void | Promise<void> = () => {}) {
    const requests: ReturnType<typeof heldAnswer>[] = [];
    const did: string[] = [];
    const held: { form: FormSave | null } = { form: null };
    function Form() {
      held.form = useFormSave();
      return null;
    }
    // The toasts are the app's: they stay when the page goes.
    const app = (shown: boolean) =>
      createElement(
        StrictMode,
        null,
        createElement(ToastProvider, null, shown ? createElement(Form) : null),
      );
    const view = render(app(true));
    const form = () => {
      if (!held.form) throw new Error("The form was never shown.");
      return held.form;
    };
    const press = () =>
      act(async () => {
        void form().run(
          () => {
            const answer = heldAnswer();
            requests.push(answer);
            return answer.promise;
          },
          {
            take: (made) => did.push(`took ${made}`),
            saved: (made) => did.push(`said ${made}`),
            failed: (error) => {
              did.push(`showed ${(error as Error).message}`);
              return failed();
            },
            left: {
              saved: (made) => `Saved ${made}`,
              open: (made) => did.push(`opened ${made}`),
              failed: "Novi could not save “Sales”",
              back: () => did.push("went back"),
            },
          },
        );
      });
    return { requests, did, form, press, go: () => view.rerender(app(false)) };
  }

  it("goes one at a time, and says how it ended in the form while the person is there", async () => {
    const { requests, did, form, press } = page();
    await press();
    await press();
    expect(requests).toHaveLength(1);
    expect(form().saving).toBe(true);
    await act(async () => requests[0]?.reject(refused));
    expect(did).toEqual(["showed “Sales” is taken."]);
    expect(form().saving).toBe(false);
    await press();
    await act(async () => requests[1]?.resolve("Sales"));
    expect(did.slice(1)).toEqual(["took Sales", "said Sales"]);
    expect(screen.queryByText(toastSaying("Saved Sales"))).toBeNull();
  });

  it.each([
    ["the page is gone", "go"],
    ["they chose to leave and the page is still there", "leave"],
  ] as const)("is said to have been made where the person went: %s", async (_when, how) => {
    const user = userEvent.setup();
    const { requests, did, form, press, go } = page();
    await press();
    act(() => (how === "go" ? go() : form().leave()));
    await act(async () => requests[0]?.resolve("Sales"));
    // Taken all the same: a page that never went away must not make it twice.
    expect(did).toEqual(["took Sales"]);
    expect(await screen.findByText(toastSaying("Saved Sales"))).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(did).toEqual(["took Sales", "opened Sales"]);
  });

  it.each([
    ["refused", refused, "“Sales” is taken."],
    [
      "lost on the way",
      lost,
      "Novi's server could not be reached. It may have been saved all the same.",
    ],
  ])("is said to have failed where the person went, and why: %s", async (_what, error, says) => {
    const user = userEvent.setup();
    const { requests, did, press, go } = page();
    await press();
    act(go);
    await act(async () => requests[0]?.reject(error));
    expect(await screen.findByText(toastSaying("Novi could not save “Sales”"))).toBeTruthy();
    expect(screen.getByText(says)).toBeTruthy();
    expect(did).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(did).toEqual(["went back"]);
  });

  it("is said to have failed when they leave while the form still reads why", async () => {
    const reading = heldAnswer();
    const { requests, form, press, go } = page(() => reading.promise.then(() => undefined));
    await press();
    await act(async () => requests[0]?.reject(refused));
    // Still on its way: what someone else saved is being read.
    expect(form().saving).toBe(true);
    act(go);
    await act(async () => reading.resolve("theirs"));
    expect(await screen.findByText(toastSaying("Novi could not save “Sales”"))).toBeTruthy();
  });

  it("is a save again after one that was left, and its answer is the form's", async () => {
    const { requests, did, form, press } = page();
    await press();
    act(() => form().leave());
    await act(async () => requests[0]?.reject(refused));
    // The page they chose never came: this one goes on.
    await press();
    await act(async () => requests[1]?.resolve("Sales"));
    expect(did).toEqual(["took Sales", "said Sales"]);
  });

  it("says nothing of a request that was ended on purpose", async () => {
    const { requests, did, press, go } = page();
    await press();
    act(go);
    await act(async () => requests[0]?.reject(new DOMException("Signed out.", "AbortError")));
    expect(did).toEqual([]);
    expect(screen.queryByText(toastSaying("Novi could not save “Sales”"))).toBeNull();
  });
});

describe("leaving with changes", () => {
  const cases = [
    {
      what: "nothing was sent",
      sent: false,
      unsaved: true,
      title: "Leave without saving?",
      says: "Your changes to “Sales” will be lost.",
    },
    {
      what: "a save is with the server",
      sent: true,
      unsaved: true,
      title: "Leave while saving?",
      says: "The save you sent may still finish. Any changes made since then will be lost.",
    },
  ];
  /** The dialog as a page draws it, telling `did` what it does. */
  const asked =
    (did: string[], client = new QueryClient()) =>
    (blocked: boolean, { sent, unsaved }: { sent: boolean; unsaved: boolean }) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(LeaveDialog, {
          blocker: blocked
            ? {
                status: "blocked",
                proceed: () => did.push("left"),
                reset: () => did.push("stayed"),
              }
            : { status: "idle", proceed: undefined, reset: undefined },
          sent,
          unsaved,
          lost: "Your changes to “Sales” will be lost.",
          onLeave: () => did.push("let go"),
        }),
      );

  it.each(cases)("says what is true when $what", async ({ sent, unsaved, title, says }) => {
    const user = userEvent.setup();
    const did: string[] = [];
    const draw = asked(did);
    const dialog = (blocked: boolean) => draw(blocked, { sent, unsaved });
    const view = render(dialog(true));
    expect(screen.getByRole("alertdialog", { name: title }).textContent).toContain(says);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(did).toEqual(["stayed"]);
    view.rerender(dialog(false));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    did.length = 0;
    view.rerender(dialog(true));
    await user.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(did.slice(0, 2)).toEqual(["let go", "left"]));
  });

  it("asks nothing once the save it was asked over is answered, and goes on", async () => {
    const did: string[] = [];
    const dialog = asked(did);
    const view = render(dialog(true, { sent: true, unsaved: true }));
    expect(screen.getByRole("alertdialog", { name: "Leave while saving?" })).toBeDefined();
    view.rerender(dialog(true, { sent: false, unsaved: false }));
    expect(did).toEqual(["let go", "left"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // A page nobody is leaving stays.
    did.length = 0;
    view.rerender(dialog(false, { sent: false, unsaved: false }));
    expect(did).toEqual([]);
  });
});
