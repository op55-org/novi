import { dashboardRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { me } from "../admin/harness.tsx";
import { BO, PASSWORD } from "../people.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A dashboard's unsaved changes are its person's, as a question's draft
 * is: a session that ends without their asking keeps them in the tab for
 * their next sign-in, which comes back to the dashboard with them; anyone
 * else signing in next finds nothing of them.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

type User = ReturnType<typeof userEvent.setup>;

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    cards: [questionCard(shownOf(QUESTIONS.orders.question), { x: 0, y: 0, w: 8, h: 4 })],
  });
  return api;
}

async function signInAs(user: User, email: string) {
  await user.type(await screen.findByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), PASSWORD);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
}

/** Ana renames the dashboard in its editor, unsaved; then her session ends elsewhere. */
async function renameThenSessionEnds(api: FakeDashboardApi, user: User) {
  const tab = openDashboard(api);
  await user.click(await screen.findByRole("button", { name: "Edit" }));
  const name = await screen.findByRole("textbox", { name: "Name" });
  await user.clear(name);
  await user.type(name, "Shop, before the session ended");

  // The next request, a read in the background, finds the session over.
  api.person = null;
  void tab.queryClient.invalidateQueries({
    queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
  });
  await waitFor(() => expect(tab.router.history.location.pathname).toBe("/auth/sign-in"));
  expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
  return tab;
}

describe("a dashboard being edited when the session ends unasked", () => {
  useBoxes(1200, 800);

  it("comes back with its changes when the person signs in again, and saves from where it started", async () => {
    const api = shop();
    const user = userEvent.setup();
    const tab = await renameThenSessionEnds(api, user);

    await signInAs(user, me(true).user.email);
    await waitFor(() =>
      expect(tab.router.history.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    const name = await screen.findByRole("textbox", { name: "Name" });
    expect(name).toHaveProperty("value", "Shop, before the session ended");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0]).toMatchObject({ revision: 1, name: "Shop, before the session ended" });
  });

  it("is kept for however long the person takes to sign in again", async () => {
    const api = shop();
    const user = userEvent.setup();
    const tab = await renameThenSessionEnds(api, user);

    // Two hours later.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 2 * 60 * 60 * 1000);
    await signInAs(user, me(true).user.email);
    await waitFor(() =>
      expect(tab.router.history.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    expect(await screen.findByRole("textbox", { name: "Name" })).toHaveProperty(
      "value",
      "Shop, before the session ended",
    );
  });

  it("asks again after the sign-in about a save that was waiting for the person's choice", async () => {
    const api = shop();
    const user = userEvent.setup();
    const tab = openDashboard(api);
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Shop, weekly");
    api.theirs = { ...api.board, revision: 2, name: "Shop (theirs)" };
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("dialog", { name: "Someone else saved this dashboard" });

    api.person = null;
    void tab.queryClient.invalidateQueries({
      queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
    });
    await waitFor(() => expect(tab.router.history.location.pathname).toBe("/auth/sign-in"));
    await signInAs(user, me(true).user.email);
    await waitFor(() =>
      expect(tab.router.history.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`),
    );
    const again = await screen.findByRole("dialog", { name: "Someone else saved this dashboard" });
    expect(
      (screen.getByRole("textbox", { name: "Name", hidden: true }) as HTMLInputElement).value,
    ).toBe("Shop, weekly");
    await user.click(
      within(again).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(api.saves.at(-1)).toMatchObject({ revision: 2, name: "Shop, weekly" });
  });

  it("is forgotten when someone else signs in next", async () => {
    const api = shop();
    const user = userEvent.setup();
    const tab = await renameThenSessionEnds(api, user);

    await signInAs(user, BO.user.email);
    await waitFor(() => expect(tab.router.history.location.pathname).toBe("/"));
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain("before the session");

    await act(() => tab.router.history.push(`/dashboard/${DASHBOARD_ID}`));
    expect(await screen.findByRole("heading", { name: "Shop overview" })).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
  });
});
