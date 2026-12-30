import {
  type ContentGrant,
  type DataGrant,
  type DataPermissions,
  EVERYONE_GROUP_ID,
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

/** My condition says "is not Spain" where it said "is Spain". */
async function changeMine(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await button("Rows of Support on Customers: Country is Spain"));
  await screen.findByRole("dialog", { name: "Row condition" });
  await choose(user, "Condition", "is not");
  await user.click(screen.getByRole("button", { name: "Update" }));
  await button("Rows of Support on Customers: Country is not Spain");
}

describe("keeping my changes on top of someone else's", () => {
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

it("asks where a group gets more by its grant and Everyone's, and says so again before saving", async () => {
  const { user, review, send, keep } = onPage();
  const { api, source, customers, support } = await limited(country("=", "Spain"));
  await choose(user, "What Support may do on Customers", "can build questions");
  const held = api.dataGrants.get(source.id);
  const isOpened = ({ groupId, scope }: DataGrant) =>
    groupId === EVERYONE_GROUP_ID && scope.kind === "table" && scope.tableId === customers;
  api.dataGrants.set(source.id, {
    revision: (held?.revision ?? 0) + 1,
    grants: (held?.grants ?? []).filter((grant) => !isOpened(grant)),
  });
  await send("Save 1 change?");
  const asked = within(await conflict()).getByRole("group", {
    name: "What Support may do on Warehouse",
  });
  const said = within(asked)
    .getAllByRole("radio")
    .map((radio) => [...(radio.closest("label")?.querySelectorAll(".perm-clashes__line") ?? [])])
    .map((lines) => lines.map((line) => line.textContent));
  expect(said).toEqual([
    [
      "Support can build questions on Customers, only rows where Country is Spain",
      "Support on Customers: set to “can build questions, only rows where Country is Spain”",
      "Everyone on Customers: set to “cannot see anything”",
    ],
    [
      "Support can see saved questions on every row of Customers",
      "Support on Customers: set to “can see saved questions, only rows where Country is Spain”",
      "Everyone on Customers: follows the wider grant",
    ],
    [
      "Support can build questions on every row of Customers",
      "Support on Customers: set to “can build questions, only rows where Country is Spain”",
      "Everyone on Customers: follows the wider grant",
    ],
  ]);
  await user.click(within(asked).getByRole("radio", { name: /^Both together/ }));
  await keep();
  const line = within(await review("Save 1 change?")).getByRole("listitem");
  expect(line.textContent).toContain(
    "With Everyone's access, Support can build questions on every row of Customers.",
  );
  expect(api.dataGrants.get(source.id)?.grants).toContainEqual(
    expect.objectContaining({ groupId: support.id, level: "view" }),
  );
});

it("says of a change to Everyone's access what other groups get by it", async () => {
  const { user, review } = onPage();
  const { theirs, queryClient } = await limited(country("=", "Spain"));
  theirs((grant) => [{ ...grant, level: "query" }]);
  await readAgain(queryClient);
  await choose(user, "What Everyone may do on Customers", "can see saved questions");
  const together = "With Everyone's access, Support can build questions on every row of Customers.";
  const lines = (dialog: HTMLElement) =>
    within(dialog)
      .getAllByRole("listitem")
      .map((line) => line.textContent?.includes(together));
  const shown = await review("Save 1 change?");
  expect(lines(shown)).toEqual([true]);

  // Under the change to Support's own access where there is one, and once.
  await user.click(within(shown).getByRole("button", { name: "Cancel" }));
  await changeMine(user);
  expect(lines(await review("Save 2 changes?"))).toEqual([false, true]);
});

it("says before saving, once, that a change on a table opens or closes writing SQL", async () => {
  const { user, review } = onPage();
  const { api, support, source, customers, orders } = warehouse();
  const held = api.dataGrants.get(source.id);
  if (!held) throw new Error("No grants");
  const grant = (scope: DataGrant["scope"], level: DataGrant["level"]): DataGrant => ({
    groupId: support.id,
    datasourceId: source.id,
    scope,
    level,
  });
  held.grants = [
    { ...grant({ kind: "source" }, "query"), native: true },
    grant({ kind: "table", tableId: customers }, "view"),
    grant({ kind: "table", tableId: orders }, "view"),
  ];
  openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Warehouse" });
  await choose(user, "What Support may do on Customers", "can build questions");
  await choose(user, "What Support may do on Orders", "can build questions");
  const shown = await review("Save 2 changes?");
  expect(within(shown).getAllByText("Support can write SQL on Warehouse.")).toHaveLength(1);
});

it("says of a choice to write SQL what it gives, and names it as set beside what people get", async () => {
  const { user, review, send } = onPage();
  const { api, support, source, customers } = warehouse();
  const grant = (scope: DataGrant["scope"], level: DataGrant["level"]): DataGrant => ({
    groupId: support.id,
    datasourceId: source.id,
    scope,
    level,
  });
  const whole = grant({ kind: "source" }, "query");
  const closed = grant({ kind: "table", tableId: customers }, "none");
  api.dataGrants.set(source.id, { revision: 1, grants: [whole, closed] });
  openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Warehouse" });
  await choose(user, "What Support may do on Warehouse", "can build questions and write SQL");
  const taken =
    "Different access to a table takes away writing SQL and seeing questions written in it.";
  // As the sentence and its line say it, to whoever hears the page.
  await screen.findByText(
    `Support can build questions on the rest of Warehouse. Not saved yet. ${taken}`,
  );
  const shown = await review("Save 1 change?");
  expect(within(shown).getByRole("listitem").textContent).toBe(
    "Changes nothing for Support.Support cannot see questions written in SQL on Warehouse.",
  );
  await user.click(within(shown).getByRole("button", { name: "Cancel" }));

  api.dataGrants.set(source.id, { revision: 2, grants: [whole] });
  await send("Save 1 change?");
  const versions = within(await conflict())
    .getAllByRole("radio")
    .map((radio) => [...(radio.closest("label")?.querySelectorAll(".perm-clashes__line") ?? [])])
    .map((lines) => lines.map((line) => line.textContent));
  expect(versions).toEqual([
    [
      "Support cannot see questions written in SQL on Warehouse",
      "Support on Warehouse: set to “can build questions and write SQL”",
      "Support on Customers: set to “cannot see anything”",
    ],
    [
      "Support can see questions written in SQL on Warehouse",
      "Support on Warehouse: set to “can build questions”",
      "Support on Customers: follows the wider grant",
    ],
    [
      "Support can write SQL on Warehouse",
      "Support on Warehouse: set to “can build questions and write SQL”",
      "Support on Customers: follows the wider grant",
    ],
  ]);
});

it("says the same of a grant where it changes and where it is why another changes nothing", async () => {
  const { user, review } = onPage();
  const { api, support, source, customers, orders } = warehouse();
  const held = api.dataGrants.get(source.id);
  if (!held) throw new Error("No grants");
  const grant = (groupId: string, scope: DataGrant["scope"]): DataGrant => ({
    groupId,
    datasourceId: source.id,
    scope,
    level: "view",
  });
  held.grants = [
    grant(EVERYONE_GROUP_ID, { kind: "source" }),
    grant(EVERYONE_GROUP_ID, { kind: "table", tableId: orders }),
    grant(support.id, { kind: "table", tableId: customers }),
  ];
  openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Warehouse" });
  await choose(user, "What Everyone may do on Warehouse", "can build questions and write SQL");
  await choose(user, "What Support may do on Customers", "can build questions");
  const shown = await review("Save 2 changes?");
  const changes = within(shown).getAllByRole("listitem");
  // Orders keeps writing SQL from everyone, whichever line says what they get.
  expect(changes[0]?.textContent).toBe(
    "Everyone can build questions on the rest of Warehouse.Everyone cannot write SQL on Warehouse.",
  );
  expect(changes[1]?.textContent).toContain(
    "Changes nothing for Support: Everyone can build questions on the rest of Warehouse, and everyone in Support is in Everyone.",
  );
});

it("says of a table closed only that it is, whatever rows were seen", async () => {
  const { user, review } = onPage();
  await limited(country("=", "Spain"));
  await choose(user, "What Support may do on Customers", "cannot see anything");
  expect(within(await review("Save 1 change?")).getByRole("listitem").textContent).toBe(
    "Support cannot see anything on Customers.",
  );
});

it("says every value of two lists that differ in one, where they are chosen and before saving", async () => {
  const { user, review, send, keep } = onPage();
  const five = (last: string): Expr => ({
    type: "call",
    fn: "in",
    args: [
      { type: "column", name: "country" },
      ...["Spain", "Italy", "France", "Peru", last].map((value) => ({
        type: "literal" as const,
        value,
      })),
    ],
  });
  const { theirs } = await limited(five("Japan"));
  await user.click(await button("Rows of Support on Customers: Country is one of 5 values"));
  const editor = await screen.findByRole("dialog", { name: "Row condition" });
  await user.click(within(editor).getByRole("button", { name: "Remove Japan" }));
  await user.type(
    within(editor).getByRole("combobox", { name: "Type a value, then Enter" }),
    "Chad{Enter}",
  );
  await user.click(within(editor).getByRole("button", { name: "Update" }));
  theirs((grant) => [{ ...grant, rowPolicy: five("Brazil") }]);
  await send("Save 1 change?");
  const words = (last: string) => `Country is Spain, Italy, France, Peru, or ${last}`;
  const asked = within(await conflict());
  expect(asked.getByText(`Before: ${words("Japan")}`)).toBeTruthy();
  expect(asked.getByRole("radio", { name: `Theirs ${words("Brazil")}` })).toBeTruthy();
  await user.click(asked.getByRole("radio", { name: `Yours ${words("Chad")}` }));
  await keep();
  const said = within(await review("Save 1 change?")).getAllByRole("definition");
  expect(said.map((each) => each.textContent)).toEqual([
    `only rows where ${words("Brazil")}`,
    `only rows where ${words("Chad")}`,
  ]);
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
