import {
  type ContentGrant,
  type DataGrant,
  type DataPermissions,
  type Expr,
  permissionRoutes,
} from "@novi/core";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { apiKey, createQueryClient } from "../../../src/api/index.ts";
import { dataKey, withSourceChoice } from "../../../src/features/admin/permissions/draft.ts";
import { useGrantDraft } from "../../../src/features/admin/permissions/useGrantDraft.ts";
import { openApp } from "../harness.tsx";
import { collection, FakePeopleNovi } from "./fake.ts";
import { choose, grantsSent, warehouse } from "./helpers.ts";

/**
 * Saving permissions someone else changed meanwhile: what only one of the
 * two changed stands, what both changed is asked, and nothing of either is
 * lost or given without a word.
 */

const country = (fn: "=" | "!=", value: string): Expr => ({
  type: "call",
  fn,
  args: [
    { type: "column", name: "country" },
    { type: "literal", value },
  ],
});
const PERSONS: Expr = {
  type: "call",
  fn: "=",
  args: [
    { type: "column", name: "country" },
    { type: "attribute", name: "country" },
  ],
};
const and = (...args: Expr[]): Expr => ({ type: "call", fn: "and", args });

/** Reads the grants again, as the page does in the background, and lets the screen take them. */
async function readAgain(queryClient: QueryClient) {
  await act(() => queryClient.invalidateQueries());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
}

const button = (name: string) => screen.findByRole("button", { name });
const conflict = () =>
  screen.findByRole("dialog", { name: "Someone else saved these permissions" });

function onPage() {
  const user = userEvent.setup();
  const review = async (title: string) => {
    await user.click(await button("Save changes"));
    return screen.findByRole("dialog", { name: title });
  };
  const send = async (title: string) =>
    user.click(within(await review(title)).getByRole("button", { name: "Save changes" }));
  const keep = async () =>
    user.click(
      within(await conflict()).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
  return { user, review, send, keep };
}

/** Support sees some customers, by `rowPolicy`; `theirs` saves other grants of Support's as someone else. */
async function limited(rowPolicy: Expr) {
  const made = warehouse();
  const { api, support, source } = made;
  const change = (to: (grant: DataGrant) => DataGrant[]) => {
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    api.dataGrants.set(source.id, {
      revision: held.revision + 1,
      grants: held.grants.flatMap((each) => (each.groupId === support.id ? to(each) : [each])),
    });
  };
  change((grant) => [{ ...grant, rowPolicy }]);
  const { queryClient } = openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Warehouse" });
  const saved = () => api.dataGrants.get(source.id)?.grants.find((g) => g.groupId === support.id);
  return { ...made, queryClient, theirs: change, saved };
}

describe("keeping my changes on top of someone else's", () => {
  /** My condition says "is not Spain" where it said "is Spain". */
  async function changeMine(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await button("Rows of Support on Customers: Country is Spain"));
    await screen.findByRole("dialog", { name: "Row condition" });
    await choose(user, "Condition", "is not");
    await user.click(screen.getByRole("button", { name: "Update" }));
    await button("Rows of Support on Customers: Country is not Spain");
  }

  it("keeps the condition they added, and the review says what the rule was and becomes", async () => {
    const { user, review, send, keep } = onPage();
    const { theirs, saved } = await limited(country("=", "Spain"));
    await changeMine(user);
    theirs((grant) => [{ ...grant, rowPolicy: and(country("=", "Spain"), country("=", "Italy")) }]);
    await send("Save 1 change?");
    expect(within(await conflict()).queryByRole("radio")).toBeNull();
    await keep();
    const shown = await review("Save 1 change?");
    const said = within(shown).getByRole("listitem");
    expect(said.textContent).toContain("Support sees different rows of Customers.");
    expect(
      within(said)
        .getAllByRole("definition")
        .map((each) => each.textContent),
    ).toEqual([
      "only rows where Country is Spain and Country is Italy",
      "only rows where Country is not Spain and Country is Italy",
    ]);
    await user.click(within(shown).getByRole("button", { name: "Save changes" }));
    await screen.findByText("Saved");
    expect(saved()?.rowPolicy).toEqual(and(country("!=", "Spain"), country("=", "Italy")));
  });

  it("saves nothing both changed until it is chosen, with both versions in words", async () => {
    const { user, send, keep } = onPage();
    const { api, theirs, saved } = await limited(country("=", "Spain"));
    await changeMine(user);
    theirs((grant) => [{ ...grant, level: "query", rowPolicy: PERSONS }]);
    await send("Save 1 change?");
    const rows = within(await conflict()).getByRole("group", {
      name: "Rows of Support on Customers",
    });
    expect(rows.textContent).toContain("Before: Country is Spain");
    const theirsSaid = within(rows).getByRole<HTMLInputElement>("radio", {
      name: "Theirs Country is the person's country",
    });
    const mineSaid = within(rows).getByRole<HTMLInputElement>("radio", {
      name: "Yours Country is not Spain",
    });
    expect([theirsSaid.checked, mineSaid.checked]).toEqual([false, false]);
    await keep();
    expect(within(rows).getByText("Choose one.")).toBeTruthy();
    expect(document.activeElement).toBe(within(rows).getAllByRole("radio")[0]);
    expect(api.callsTo("PUT", /permissions/)).toHaveLength(1);

    // My rows at their level is more than either of us gave: that is asked too.
    await user.click(mineSaid);
    await keep();
    const whole = within(await conflict()).getByRole("group", {
      name: "What Support may do on Warehouse",
    });
    expect(
      within(whole)
        .getAllByRole("radio")
        .map((radio) => radio.closest("label")?.textContent),
    ).toEqual([
      "YoursCustomers: can see saved questions, only rows where Country is not Spain",
      "TheirsCustomers: can build questions, only rows where Country is the person's country",
      "Both togetherCustomers: can build questions, only rows where Country is not Spain",
    ]);
    expect(api.callsTo("PUT", /permissions/)).toHaveLength(1);
    await user.click(within(whole).getByRole("radio", { name: /^Both together/ }));
    await keep();
    await send("Save 1 change?");
    await screen.findByText("Saved");
    expect(saved()).toMatchObject({ level: "query", rowPolicy: country("!=", "Spain") });
  });
});

it("shows what was read last after a save's answer that comes later than it", async () => {
  const { user, send } = onPage();
  const { api, queryClient, theirs } = await limited(country("=", "Spain"));
  await choose(user, "What Analysts may do on Warehouse", "can see saved questions");
  const answer = api.hold("PUT", /permissions\/data/);
  await send("Save 1 change?");
  await waitFor(() => expect(answer.count()).toBe(1));
  theirs(({ rowPolicy: _, ...grant }) => [grant]);
  await readAgain(queryClient);
  await act(async () => answer.end());
  await screen.findByText("Saved");
  await screen.findByRole("button", { name: "Limit the rows of Support on Customers" });

  await user.click(screen.getByRole("link", { name: "Collections" }));
  await screen.findByRole("list", { name: "Groups on collections" });
  const again = api.hold("GET", /permissions\/data/);
  await user.click(screen.getByRole("link", { name: "Data" }));
  await screen.findByRole("button", { name: "Limit the rows of Support on Customers" });
  again.end();
  const [read] = queryClient.getQueriesData<DataPermissions>({
    queryKey: apiKey(permissionRoutes.data),
  });
  expect(read?.[1]?.revision).toBe(3);
});

describe("a group deleted elsewhere", () => {
  it("takes its grants from a draft without changes, which saves again", async () => {
    const { user, send } = onPage();
    const { api, support, queryClient } = await limited(country("=", "Spain"));
    api.removeGroup(support.id);
    await readAgain(queryClient);
    await choose(user, "What Analysts may do on Warehouse", "can see saved questions");
    await send("Save 1 change?");
    await screen.findByText("Saved");
    expect(grantsSent(api).some((grant) => grant.groupId === support.id)).toBe(false);
  });

  it("is said of the changes for it, which alone are dropped", async () => {
    const { user, review, send, keep } = onPage();
    const { api, support, queryClient } = await limited(country("=", "Spain"));
    await choose(user, "What Support may do on Customers", "can build questions");
    await choose(user, "What Analysts may do on Warehouse", "can see saved questions");
    api.removeGroup(support.id);
    await readAgain(queryClient);
    const refused = await review("Save 1 change?");
    expect(within(refused).getByRole("alert").textContent).toContain(
      "Support can build questions on Customers. Support was deleted.",
    );
    expect(
      within(refused).getByRole<HTMLButtonElement>("button", { name: "Save changes" }).disabled,
    ).toBe(true);
    await user.click(within(refused).getByRole("button", { name: "Drop 1 change" }));
    await user.click(within(refused).getByRole("button", { name: "Save changes" }));
    // Its grants went at a revision of their own: met as any change of someone else's is.
    await keep();
    await send("Save 1 change?");
    await screen.findByText("Saved");
    const sent = grantsSent(api);
    expect(sent.some((grant) => grant.groupId === support.id)).toBe(false);
    expect(sent).toContainEqual(
      expect.objectContaining({ scope: { kind: "source" }, level: "view" }),
    );
  });

  it("is said too where only the server knows it, and no revision moved", async () => {
    const { user, review, send } = onPage();
    const { api, analysts } = warehouse();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    api.removeGroup(analysts.id);
    await send("Save 1 change?");
    const refused = await screen.findByRole("dialog", { name: "Nothing to save" });
    expect(within(refused).getByRole("alert").textContent).toContain("Analysts was deleted.");
    await user.click(within(refused).getByRole("button", { name: "Drop 1 change" }));
    await waitFor(() => expect(screen.queryByText("1 change not saved")).toBeNull());
    // Nothing of it is left behind to refuse the next one.
    await choose(user, "What Support may do on Warehouse", "can build questions");
    await user.click(
      within(await review("Save 1 change?")).getByRole("button", { name: "Save changes" }),
    );
    await screen.findByText("Saved");
  });
});

it("says of a collection deleted elsewhere which change was for it", async () => {
  const { user, send } = onPage();
  const api = new FakePeopleNovi();
  api.group("Finance");
  const reports = "01a24000-0000-7000-8000-00000000d001";
  api.collections.push(collection(reports, "Reports"));
  const grant: ContentGrant = {
    groupId: api.group("Sales").id,
    collectionId: reports,
    level: "view",
  };
  api.content.grants = [grant];
  openApp("/admin/permissions/collections", api);
  await screen.findByRole("list", { name: "Groups on collections" });
  await choose(user, "What Finance may do in Our analytics", "can see");
  await choose(user, "What Sales may do in Reports", "can edit");
  // Gone with its grant left behind: a server that lost the race with this read.
  api.collections = api.collections.filter((node) => node.id !== reports);
  await send("Save 2 changes?");
  const refused = await screen.findByRole("dialog", { name: "Save 1 change?" });
  expect(within(refused).getByRole("alert").textContent).toContain(
    "Sales can edit Reports. Reports was deleted.",
  );
});

it("keeps one name for each place through any number of Discard and Undo, and none once saved", async () => {
  const { api, source, analysts } = warehouse();
  const initial = api.dataPermissions(source.id);
  const queryClient = createQueryClient();
  let saved = initial;
  const { result, rerender } = renderHook(
    ({ initial }: { initial: DataPermissions }) =>
      useGrantDraft<DataGrant, DataPermissions, string>({
        initial,
        queryKey: ["grants"],
        keyOf: dataKey,
        namesIn: (read) => read.tables.map((table) => [table.id, table.name] as const),
        merge: ({ mine }) => ({ held: mine, clashes: [] }),
        read: () => Promise.reject(new Error("Not read")),
        // As it is answered where someone else removed the grant on the one table named.
        replace: async ({ revision, grants }) => {
          saved = { ...initial, revision: revision + 1, grants, tables: [] };
          return saved;
        },
      }),
    {
      initialProps: { initial },
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
  const { held } = result.current;
  act(() => result.current.change(withSourceChoice(held, analysts.id, source.id, "view")));
  for (let time = 0; time < 40; time++) {
    let undo = () => {};
    act(() => {
      undo = result.current.discard().undo;
    });
    act(() => undo());
  }
  expect(result.current.changes).toHaveLength(1);
  expect([...result.current.names.values()]).toEqual(["customers"]);
  await act(() => result.current.save());
  rerender({ initial: saved });
  expect(result.current.changes).toEqual([]);
  expect(result.current.names.size).toBe(0);
});
