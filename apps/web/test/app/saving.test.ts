import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ReactNode, StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LeaveDialog, useOneAtATime, useSaveMutation, useSubmit } from "../../src/app/saving.tsx";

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
  return { client, requests, said, button, reconnect };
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
    const { requests, said, button, reconnect } = saver();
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
  });
});

describe("a save answered after its thing left the screen", () => {
  it.each(["saved", "failed"] as const)("does nothing there but read again: %s", async (end) => {
    const { client, requests, said, button } = saver();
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
    {
      what: "it was saved while asking",
      sent: false,
      unsaved: false,
      title: "Leave this page?",
      says: "Your changes are saved.",
    },
  ];
  it.each(cases)("says what is true when $what", async ({ sent, unsaved, title, says }) => {
    const user = userEvent.setup();
    const client = new QueryClient();
    const did: string[] = [];
    const dialog = (blocked: boolean) =>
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
});
