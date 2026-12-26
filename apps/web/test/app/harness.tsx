import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import { expect, onTestFinished, vi } from "vitest";
import { createNoviApp, NoviApp } from "../../src/app/create.tsx";
import type { FakeBrowserNovi, Person } from "./fake.ts";

/**
 * Tabs of the app over a fake server: the real app, router, shell, and
 * pages. Tabs opened in one test share the server's session cookie and
 * hear each other as tabs of one browser do.
 */

export type User = ReturnType<typeof userEvent.setup>;

/** Opens the app at `path` in a new tab. */
export function openTab(api: FakeBrowserNovi, path: string) {
  vi.stubGlobal("fetch", api.fetch);
  const app = createNoviApp({
    history: createMemoryHistory({ initialEntries: [path] }),
    // A failure shows at once, not after the retries a real network deserves.
    retry: false,
  });
  onTestFinished(() => app.close());
  const view = render(<NoviApp app={app} />);
  return {
    app,
    view,
    /** What this tab shows (dialogs and toasts float outside it). */
    page: () => within(view.container),
    /** Where this tab is. */
    path: () => app.location().pathname,
  };
}

export type Tab = ReturnType<typeof openTab>;

/** Signs `person` in on the sign-in page this tab shows. */
export async function signIn(user: User, tab: Tab, person: Person) {
  const page = tab.page();
  await user.type(await page.findByLabelText("Email"), person.email);
  await user.type(page.getByLabelText("Password"), person.password);
  await user.click(page.getByRole("button", { name: "Sign in" }));
}

/** Signs out through the account menu of this tab. */
export async function signOut(user: User, tab: Tab) {
  await user.click(await tab.page().findByRole("button", { name: /^Account menu for/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
}

/** Everything a tab's query cache holds, as text, for checking nothing of someone is left. */
export function cached(tab: Tab): string {
  return JSON.stringify(
    tab.app
      .queryClient()
      .getQueryCache()
      .getAll()
      .map((query) => query.state.data ?? null),
  );
}

/** Everything this tab's requests keep of what was sent and read, as text: no password is in it. */
export function remembered(tab: Tab): string {
  const sent = tab.app
    .queryClient()
    .getMutationCache()
    .getAll()
    .map((mutation) => mutation.state);
  return JSON.stringify(sent) + cached(tab);
}

/** What this tab keeps in session storage under the app's prefix. */
export function keptInTab(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < sessionStorage.length; index++) {
    const key = sessionStorage.key(index);
    if (key?.startsWith("novi.")) keys.push(key);
  }
  return keys;
}

/** Fails unless no text of the page or its floating parts mentions `text`. */
export function expectNowhere(text: string | RegExp) {
  expect(screen.queryAllByText(text)).toEqual([]);
}
