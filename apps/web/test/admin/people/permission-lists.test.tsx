import {
  attr,
  type ContentGrant,
  type ContentLevel,
  call,
  col,
  type DataGrant,
  EVERYONE_GROUP_ID,
  lit,
  permissionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { apiKey } from "../../../src/api/index.ts";
import { pickCollection } from "../../pick.ts";
import { openApp } from "../harness.tsx";
import { collection, FakePeopleNovi } from "./fake.ts";
import { choose, grantsSent } from "./helpers.ts";

/**
 * A group with different access to more places than are drawn at once: its
 * list is drawn a part at a time, every row of it is reached by a search,
 * and what is not drawn is kept and saved as what is.
 */

/** Tables t000 on; Everyone builds on each by a grant of its own, and Support sees the last. */
function longList(count: number) {
  const api = new FakePeopleNovi();
  const support = api.group("Support");
  const names = Array.from({ length: count }, (_, at) => `t${String(at).padStart(3, "0")}`);
  const source = api.addSource(
    "Lake",
    names.map((name) => [name, "id:integer", "home_country:string"]),
  );
  const held = api.dataGrants.get(source.id);
  if (!held) throw new Error("No grants");
  const grant = (groupId: string, name: string, level: DataGrant["level"]): DataGrant => ({
    groupId,
    datasourceId: source.id,
    scope: { kind: "table", tableId: api.tableId(source.id, name) },
    level,
  });
  held.grants = names.map((name) => grant(EVERYONE_GROUP_ID, name, "query"));
  return { api, support, source, held, grant };
}

const listOf = (group: string) =>
  screen.findByRole("list", { name: `Where ${group}'s access differs` });
const rows = (list: HTMLElement) =>
  [...list.querySelectorAll(".perm-place")].map((place) => place.textContent ?? "");
const level = (table: string) => `What Everyone may do on ${table}`;
const search = () => screen.getByRole("searchbox", { name: "Search Everyone's different access" });
/** The tables whose fields were asked for, in order. */
const asked = (api: FakePeopleNovi) =>
  api
    .callsTo("POST", /\/tables\/fields$/)
    .flatMap((each) => (each.body as { tables: { name: string }[] }).tables)
    .map((table) => table.name.replace("t", "T"));

/** Presses Save changes, then again in the list of changes; what that list said. */
async function save(user: ReturnType<typeof userEvent.setup>, api: FakePeopleNovi) {
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  const review = await screen.findByRole("dialog", { name: /^Save \d+ changes?\?$/ });
  const said = within(review)
    .getAllByRole("listitem")
    .map((line) => line.textContent);
  await user.click(within(review).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
  return said;
}

describe("a group with different access to many tables", () => {
  it("draws a part at a time, and asks for the fields of the tables drawn, each once", async () => {
    const user = userEvent.setup();
    const { api } = longList(120);
    openApp("/admin/permissions", api);
    const list = await listOf("Everyone");
    expect(rows(list)).toHaveLength(50);
    expect(screen.getByText("120 tables and schemas")).toBeTruthy();
    expect(await screen.findByText("Showing 50 of 120")).toBeTruthy();
    await waitFor(() => expect(asked(api).sort()).toEqual(rows(list).sort()));

    const more = screen.getByRole("button", { name: "Show more" });
    await user.click(more);
    expect(rows(list)).toHaveLength(100);
    expect(document.activeElement).toBe(more);
    await waitFor(() => expect(asked(api).sort()).toEqual(rows(list).sort()));

    // A change to one, or taking one away, starts the list again no more than a save does.
    const [far = "", next = ""] = rows(list).slice(80);
    await choose(user, level(far), "cannot see anything");
    expect(rows(list)).toHaveLength(100);
    await user.click(
      screen.getByRole("button", { name: `Remove Everyone's different access to ${far}` }),
    );
    expect(rows(list)).toHaveLength(100);
    expect(rows(list)).not.toContain(far);
    // The keyboard goes on from the row that took its place.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: `Remove Everyone's different access to ${next}` }),
    );
    await save(user, api);
    await screen.findByText("Saved");
    expect(rows(list)).toHaveLength(100);

    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(rows(list)).toHaveLength(119);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    await waitFor(() => expect(asked(api).sort()).toEqual([...rows(list), far].sort()));
  });

  it("has no search and no more to show where one part is all of it", async () => {
    openApp("/admin/permissions", longList(50).api);
    expect(rows(await listOf("Everyone"))).toHaveLength(50);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(screen.queryByText("50 tables and schemas")).toBeNull();
  });

  it("finds every row by what it says, those whose table is named first", async () => {
    const user = userEvent.setup();
    const { api, held, source, grant } = longList(120);
    // A table named as a level is worded, one with a policy, and one closed: all far down.
    const see = api.tables.get(source.id)?.[117];
    if (!see) throw new Error("No table");
    see.displayName = "Questions asked";
    held.grants[110] = {
      ...grant(EVERYONE_GROUP_ID, "t110", "query"),
      rowPolicy: call("!=", [col("home_country"), attr("region")]),
    };
    held.grants[115] = grant(EVERYONE_GROUP_ID, "t115", "none");
    openApp("/admin/permissions", api);
    await listOf("Everyone");
    const found = async (words: string) => {
      await user.clear(search());
      await user.type(search(), words);
      return rows(await listOf("Everyone"));
    };
    expect(await found("t11")).toEqual(
      ["T110", "T111", "T112", "T113", "T114", "T115", "T116", "T118", "T119"].sort(),
    );
    expect(screen.getByText("9 of 120 tables and schemas")).toBeTruthy();
    expect(await found("cannot see")).toEqual(["T115"]);
    // As the row writes it, its operator too, and its column as the database names it.
    expect(await found("cannot see anything on T115")).toEqual(["T115"]);
    expect(await found("only rows where home_country is not the person's region")).toEqual([
      "T110",
    ]);
    expect(await found("Home country is the person's")).toEqual(["T110"]);
    const questions = await found("questions");
    expect(questions).toHaveLength(50);
    expect(questions[0]).toBe("Questions asked");

    await user.clear(search());
    await user.type(search(), "nowhere");
    expect(screen.getByText("No table or schema matches “nowhere”")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Where Everyone's access differs" })).toBeNull();
    const [clear] = screen.getAllByRole("button", { name: "Clear the search" }).slice(-1);
    if (!clear) throw new Error("Nothing clears the search");
    await user.click(clear);
    expect(document.activeElement).toBe(search());
    expect(rows(await listOf("Everyone"))).toHaveLength(50);
  });

  it("keeps a row found while it is changed, and saves changes a search hides", async () => {
    const user = userEvent.setup();
    const { api, held, grant, source } = longList(120);
    held.grants[115] = grant(EVERYONE_GROUP_ID, "t115", "none");
    openApp("/admin/permissions", api);
    await listOf("Everyone");
    await user.type(search(), "cannot see");
    await choose(user, level("T115"), "can see saved questions");
    // It no longer says what was searched for, and is still there, with the keyboard on it.
    expect(rows(await listOf("Everyone"))).toEqual(["T115"]);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: level("T115") }));
    await user.click(search());
    expect(rows(await listOf("Everyone"))).toEqual(["T115"]);

    // The only one found, taken away: the keyboard goes to the search.
    await user.clear(search());
    await user.type(search(), "t116");
    await user.click(
      screen.getByRole("button", { name: "Remove Everyone's different access to T116" }),
    );
    expect(screen.getByText("No table or schema matches “t116”")).toBeTruthy();
    expect(document.activeElement).toBe(search());

    // Neither is drawn now; both are changes, and are what is saved.
    await user.clear(search());
    await user.type(search(), "t003");
    expect(rows(await listOf("Everyone"))).toEqual(["T003"]);
    expect(screen.getByText("2 changes not saved")).toBeTruthy();
    expect(await save(user, api)).toEqual([
      "Everyone can see saved questions on T115.",
      "Everyone follows the wider grant on T116.",
    ]);
    const sent = grantsSent(api);
    const levelOn = (name: string) =>
      sent.find(
        ({ scope }) => scope.kind === "table" && scope.tableId === api.tableId(source.id, name),
      )?.level;
    expect(sent).toHaveLength(119);
    expect([levelOn("t115"), levelOn("t116"), levelOn("t117")]).toEqual([
      "view",
      undefined,
      "query",
    ]);
  });

  it("stops naming a row someone else changed, but not one with a change or the keyboard in it", async () => {
    const user = userEvent.setup();
    const { api, held, grant } = longList(120);
    const policy = call("=", [col("home_country"), lit("Croatia")]);
    const names = ["t115", "t116", "t117"];
    const at = (name: string) => Number(name.slice(1));
    for (const name of names)
      held.grants[at(name)] = {
        ...grant(EVERYONE_GROUP_ID, name, "query"),
        rowPolicy: policy,
      };
    const { queryClient } = openApp("/admin/permissions", api);
    await listOf("Everyone");
    await user.type(search(), "croatia");
    expect(rows(await listOf("Everyone"))).toEqual(["T115", "T116", "T117"]);
    /** Another administrator saves these without their policies, and the page reads that. */
    const theirs = async (...changed: string[]) => {
      held.grants = held.grants.map((each, index) =>
        changed.some((name) => at(name) === index)
          ? { ...each, level: "view" as const, rowPolicy: undefined }
          : each,
      );
      held.revision += 1;
      await act(() => queryClient.invalidateQueries({ queryKey: apiKey(permissionRoutes.data) }));
    };
    await theirs("t116");
    await waitFor(async () => expect(rows(await listOf("Everyone"))).toEqual(["T115", "T117"]));

    // With its policy's editor open, a row stays until the keyboard goes elsewhere.
    await user.click(await screen.findByRole("button", { name: /^Rows of Everyone on T117: / }));
    await screen.findByRole("dialog", { name: "Row condition" });
    await theirs("t115", "t117");
    await waitFor(async () => expect(rows(await listOf("Everyone"))).toEqual(["T117"]));
    await user.keyboard("{Escape}");
    // A press on the empty page is elsewhere too, though it gives nothing the keyboard.
    await user.click(document.body);
    expect(screen.getByText("No table or schema matches “croatia”")).toBeTruthy();
  });

  it("keeps the row in use drawn where another comes before it in the list", async () => {
    const user = userEvent.setup();
    const { api, held, grant } = longList(51);
    const [first = grant(EVERYONE_GROUP_ID, "t000", "query"), ...others] = held.grants;
    held.grants = [{ ...first, level: "none" }, ...others];
    const { queryClient } = openApp("/admin/permissions", api);
    await listOf("Everyone");
    await user.type(search(), "build");
    expect(rows(await listOf("Everyone"))).toHaveLength(50);
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Everyone on T050" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    held.grants = [first, ...others];
    held.revision += 1;
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(permissionRoutes.data) }));
    await waitFor(async () => expect(rows(await listOf("Everyone"))).toHaveLength(51));
    expect(editor.isConnected).toBe(true);
    await user.keyboard("{Escape}");
    await user.click(search());
    expect(rows(await listOf("Everyone"))).toHaveLength(50);
  });

  it("asks for no fields again while its answers are searched, and keeps the search it was given", async () => {
    const user = userEvent.setup();
    const { api } = longList(51);
    openApp("/admin/permissions", api);
    const list = await listOf("Everyone");
    await waitFor(() => expect(asked(api)).toHaveLength(50));
    await screen.findByRole("button", {
      name: `Limit the rows of Everyone on ${rows(list)[49]}`,
    });
    const first = rows(list)[0] ?? "";
    await user.type(search(), first);
    await user.clear(search());
    await user.type(search(), "nowhere");
    await user.clear(search());
    expect(asked(api)).toHaveLength(50);

    // One part is all of it once a row goes; clearing the search still leaves the keyboard there.
    await user.type(search(), first);
    await user.click(
      screen.getByRole("button", { name: `Remove Everyone's different access to ${first}` }),
    );
    await user.clear(search());
    expect(rows(await listOf("Everyone"))).toHaveLength(50);
    expect(document.activeElement).toBe(search());
  });

  it("shows the access someone else has just given a table instead of replacing it", async () => {
    const user = userEvent.setup();
    const { api, held } = longList(120);
    const theirs = held.grants.pop();
    if (!theirs) throw new Error("No grant");
    const { queryClient } = openApp("/admin/permissions", api);
    await listOf("Everyone");
    await user.click(
      screen.getByRole("button", { name: "Different access to a table or schema for Everyone" }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Everyone" });
    await user.click(within(panel).getByRole("combobox", { name: "Schema or table" }));
    await user.type(screen.getByRole("combobox", { name: "Search tables" }), "t119");
    await user.click(await screen.findByRole("option", { name: "T119" }));
    held.grants = [...held.grants, theirs];
    held.revision += 1;
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(permissionRoutes.data) }));
    await screen.findByText("120 tables and schemas");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("combobox", { name: level("T119") })),
    );
    expect(document.activeElement?.textContent).toBe("can build questions");
    expect(
      screen.getByText(
        "Someone else has already given Everyone different access to T119. Nothing changed.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("goes to a grant far down its group's list, through searches that hide it", async () => {
    const user = userEvent.setup();
    const { api, support, held, grant } = longList(120);
    held.grants.push(grant(support.id, "t117", "view"));
    for (let n = 0; n < 7; n++) api.group(`Team ${n}`);
    openApp("/admin/permissions", api);
    await listOf("Support");
    const target = () => screen.getByRole("combobox", { name: level("T117") });
    expect(rows(await listOf("Everyone"))).not.toContain("T117");
    await user.click(screen.getByRole("button", { name: "Go to Everyone" }));
    await waitFor(() => expect(document.activeElement).toBe(target()));
    expect(rows(await listOf("Everyone"))).toEqual(["T117"]);

    // Again, with its list searched for something else and its group hidden, from the changes.
    await user.clear(search());
    await user.type(search(), "t003");
    await choose(user, "What Support may do on T117", "can build questions");
    await user.type(screen.getByRole("searchbox", { name: "Search groups" }), "support");
    expect(screen.queryByRole("list", { name: "Where Everyone's access differs" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Go to Everyone" }));
    await waitFor(() => expect(document.activeElement).toBe(target()));

    // Once there, the list is the person's again.
    await user.clear(search());
    expect(rows(await listOf("Everyone"))).toHaveLength(50);
  });

  it("shows an exception just added where the list would not draw it", async () => {
    const user = userEvent.setup();
    const { api, held } = longList(120);
    held.grants.pop();
    openApp("/admin/permissions", api);
    await listOf("Everyone");
    await user.click(
      screen.getByRole("button", { name: "Different access to a table or schema for Everyone" }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Everyone" });
    await user.click(within(panel).getByRole("combobox", { name: "Schema or table" }));
    await user.type(screen.getByRole("combobox", { name: "Search tables" }), "t119");
    await user.click(await screen.findByRole("option", { name: "T119" }));
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    expect(rows(await listOf("Everyone"))).toEqual(["T119"]);
  });
});

/** Collections c000 on, and Zagreb after them by name; Everyone sees all, and edits each by a grant of its own. */
function longCollections(count: number) {
  const api = new FakePeopleNovi();
  const names = [
    "Zagreb",
    ...Array.from({ length: count - 1 }, (_, at) => `c${String(at).padStart(3, "0")}`),
  ];
  const id = (name: string) =>
    `01a24000-0000-7000-8000-${String(names.indexOf(name)).padStart(12, "0")}`;
  api.collections.push(...names.map((name) => collection(id(name), name)));
  const grant = (name: string, level: ContentLevel): ContentGrant => ({
    groupId: EVERYONE_GROUP_ID,
    collectionId: id(name),
    level,
  });
  api.content.grants = [
    { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
    ...names.map((name) => grant(name, "edit")),
  ];
  /** Another administrator saves these grants in place of the ones held, and the page reads that. */
  const theirs = async (queryClient: QueryClient, grants: ContentGrant[]) => {
    api.content = { revision: api.content.revision + 1, grants };
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(permissionRoutes.content) }));
  };
  return { api, id, grant, theirs };
}

const collectionLevel = (name: string) => `What Everyone may do in ${name}`;

describe("a group with different access to many collections", () => {
  /** Opens the panel that gives Everyone different access, with Zagreb chosen. */
  async function choosesZagreb(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole("button", { name: "Different access to a collection for Everyone" }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Everyone" });
    await user.click(within(panel).getByRole("button", { name: "Collection" }));
    await pickCollection(user, ["Our analytics", "Zagreb"]);
    return within(panel).getByRole("button", { name: "Add" });
  }

  it("shows the access someone else has just given a collection instead of replacing it", async () => {
    const user = userEvent.setup();
    const { api, id, grant, theirs } = longCollections(120);
    const all = api.content.grants;
    api.content.grants = all.filter((each) => each.collectionId !== id("Zagreb"));
    const { queryClient } = openApp("/admin/permissions/collections", api);
    await listOf("Everyone");
    const add = await choosesZagreb(user);
    await theirs(queryClient, [...api.content.grants, grant("Zagreb", "none")]);
    await user.click(add);
    const level = await screen.findByRole("combobox", { name: collectionLevel("Zagreb") });
    expect(level.textContent).toBe("cannot see");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(level));
    expect(
      screen.getByText(
        "Someone else has already given Everyone different access to Zagreb. Nothing changed.",
      ),
    ).toBeTruthy();
  });

  it("draws a part at a time, and starts no list again for a change or a removal", async () => {
    const user = userEvent.setup();
    const { api, id, grant } = longCollections(120);
    openApp("/admin/permissions/collections", api);
    const list = await listOf("Everyone");
    expect(rows(list)).toHaveLength(50);
    expect(screen.getByText("120 collections")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(rows(list)).toHaveLength(100);

    await choose(user, collectionLevel("c080"), "cannot see");
    await user.click(
      screen.getByRole("button", { name: "Remove Everyone's different access to c081" }),
    );
    expect(rows(list)).toHaveLength(100);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Remove Everyone's different access to c082" }),
    );
    expect(await save(user, api)).toEqual([
      "Everyone cannot see c080.",
      "Everyone follows the wider grant on c081.",
    ]);
    // What was not drawn is saved as it was.
    expect(api.content.grants).toHaveLength(120);
    expect(api.content.grants).toContainEqual(grant("c080", "none"));
    expect(api.content.grants).toContainEqual(grant("Zagreb", "edit"));
    expect(api.content.grants.some((each) => each.collectionId === id("c081"))).toBe(false);
  });

  it("finds a collection by its path and by what its row says, and keeps the one in use", async () => {
    const user = userEvent.setup();
    const { api, id, grant, theirs } = longCollections(120);
    const inside = api.collections.find((each) => each.id === id("c110"));
    if (!inside) throw new Error("No collection");
    inside.parentId = id("Zagreb");
    const all = api.content.grants;
    const closed = [grant("c115", "none"), grant("c116", "none"), grant("c117", "view")];
    const others = all.filter(
      (each) => !closed.some((one) => one.collectionId === each.collectionId),
    );
    api.content.grants = [...others, ...closed];
    const { queryClient } = openApp("/admin/permissions/collections", api);
    await listOf("Everyone");
    const found = async (words: string) => {
      await user.clear(search());
      await user.type(search(), words);
      return rows(await listOf("Everyone"));
    };
    expect(await found("zagreb")).toEqual(["Zagreb", "Zagreb / c110"]);
    expect(screen.getByText("2 of 120 collections")).toBeTruthy();
    // As the top collection gives it, and as the one it is in does.
    expect(await found("changes nothing")).toEqual(["c117", "Zagreb / c110"]);
    expect(await found("cannot see")).toEqual(["c115", "c116"]);

    // Someone else opens both: the one the keyboard is in stays until it leaves.
    act(() => screen.getByRole("combobox", { name: collectionLevel("c116") }).focus());
    await theirs(queryClient, all);
    await waitFor(async () => expect(rows(await listOf("Everyone"))).toEqual(["c116"]));
    await user.click(search());
    expect(screen.getByText("No collection matches “cannot see”")).toBeTruthy();

    // One changed here stays after the keyboard has left it, until it is saved.
    await user.clear(search());
    await user.type(search(), "changes nothing");
    await choose(user, collectionLevel("Zagreb / c110"), "cannot see");
    await user.click(search());
    expect(rows(await listOf("Everyone"))).toEqual(["Zagreb / c110"]);
  });

  it("keeps the row in use as the list grows past one part, and shrinks to one, under it", async () => {
    const user = userEvent.setup();
    const { api, id, grant, theirs } = longCollections(51);
    const all = api.content.grants;
    const c000 = (level: ContentLevel) =>
      all.map((each) => (each.collectionId === id("c000") ? grant("c000", level) : each));
    const last = () => screen.getByRole("combobox", { name: collectionLevel("Zagreb") });
    api.content.grants = all.filter((each) => each.collectionId !== id("c000"));
    const { queryClient } = openApp("/admin/permissions/collections", api);
    await listOf("Everyone");
    act(() => last().focus());
    const used = document.activeElement;
    expect(used).toBe(last());
    await theirs(queryClient, all);
    await screen.findByText("51 collections");
    expect(document.activeElement).toBe(used);

    // One part is all of it again, and its search stays: a row found is kept there too.
    const fifty = (level: ContentLevel) =>
      c000(level).filter((each) => each.collectionId !== id("Zagreb"));
    await theirs(queryClient, fifty("none"));
    await user.type(search(), "cannot see");
    act(() => screen.getByRole("combobox", { name: collectionLevel("c000") }).focus());
    await theirs(queryClient, fifty("edit"));
    const row = screen.getByRole("combobox", { name: collectionLevel("c000") });
    await waitFor(() => expect(row.textContent).toBe("can edit"));
    expect(document.activeElement).toBe(row);
  });

  it("shows an exception just added where the list would not draw it", async () => {
    const user = userEvent.setup();
    const { api, id } = longCollections(120);
    api.content.grants = api.content.grants.filter((each) => each.collectionId !== id("Zagreb"));
    openApp("/admin/permissions/collections", api);
    await listOf("Everyone");
    await user.click(await choosesZagreb(user));
    expect(rows(await listOf("Everyone"))).toEqual(["Zagreb"]);
  });
});
