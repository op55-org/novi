import {
  type ContentGrant,
  type DataGrant,
  DataGrantIndex,
  type DataScope,
  decidingTables,
  EVERYONE_GROUP_ID,
  type Expr,
  resolveTableAccess,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import { contentKey, dataKey, grantMap } from "../../../src/features/admin/permissions/draft.ts";
import {
  type Clash,
  mergeContentGrants,
  mergeDataGrants,
  type Side,
} from "../../../src/features/admin/permissions/merge.ts";
import { givesAtMost, policyOf } from "../../../src/features/admin/permissions/rules.ts";

/** What two administrators' changes to the same grants come to, from what both began from. */

const GROUP = "01a24000-0000-7000-8000-0000000000a1";
const OTHER = "01a24000-0000-7000-8000-0000000000a2";
const SOURCE = "01a24000-0000-7000-8000-0000000000b1";

const is = (column: string, value: string): Expr => ({
  type: "call",
  fn: "=",
  args: [
    { type: "column", name: column },
    { type: "literal", value },
  ],
});
const join = (fn: "and" | "or", ...args: Expr[]): Expr => ({ type: "call", fn, args });
const all = (...conditions: Expr[]): Expr | undefined =>
  conditions.length > 1 ? join("and", ...conditions) : conditions[0];

const SPAIN = is("country", "Spain");
const ITALY = is("country", "Italy");
const FRANCE = is("country", "France");
const PAID = is("status", "Paid");
const OPEN = is("status", "Open");
const SMALL = is("size", "small");

const table = (level: DataGrant["level"], rowPolicy?: Expr, tableId = "customers"): DataGrant => ({
  groupId: GROUP,
  datasourceId: SOURCE,
  scope: { kind: "table", tableId },
  level,
  ...(rowPolicy ? { rowPolicy } : {}),
});
const source = (level: DataGrant["level"], native = false): DataGrant => ({
  groupId: GROUP,
  datasourceId: SOURCE,
  scope: { kind: "source" },
  level,
  ...(native ? { native } : {}),
});

type Three = [base: DataGrant[], mine: DataGrant[], theirs: DataGrant[]];
const merge = ([base, mine, theirs]: Three, choices: Record<string, Side> = {}) =>
  mergeDataGrants(
    {
      base: grantMap(base, dataKey),
      mine: grantMap(mine, dataKey),
      theirs: grantMap(theirs, dataKey),
      choices: new Map(Object.entries(choices)),
      isGone: (id) => id === OTHER,
    },
    () => null,
  );
/** A set of grants whatever their order. */
const sorted = <G>(grants: Iterable<G>) => [...grants].map((each) => JSON.stringify(each)).sort();

/** A merge with every clash answered by one side, the ones that come of it too. */
function chosen(three: Three, side: Side) {
  let choices: Record<string, Side> = {};
  for (;;) {
    const merged = merge(three, choices);
    const open = merged.clashes.filter(({ id }) => !(id in choices));
    if (open.length === 0) return [...merged.held.values()];
    choices = { ...choices, ...Object.fromEntries(open.map(({ id }) => [id, side])) };
  }
}

describe("a part only one of them changed is as they have it", () => {
  const RULE = table("view", all(SPAIN));
  const CASES: [what: string, three: Three, merged: DataGrant[]][] = [
    ["only mine", [[RULE], [table("query", all(ITALY))], [RULE]], [table("query", all(ITALY))]],
    ["only theirs", [[RULE], [RULE], []], []],
    ["both the same", [[RULE], [table("none")], [table("none")]], [table("none")]],
    [
      "my condition changed, one of theirs added",
      [[RULE], [table("view", all(ITALY))], [table("view", all(SPAIN, PAID))]],
      [table("view", all(ITALY, PAID))],
    ],
    [
      "a condition of mine and one of theirs, where neither was there",
      [[table("view")], [table("view", SPAIN)], [table("view", PAID)]],
      [table("view", all(PAID, SPAIN))],
    ],
    [
      "one of mine removed, another of theirs added",
      [
        [table("view", all(SPAIN, SMALL))],
        [table("view", all(SMALL))],
        [table("view", all(SPAIN, SMALL, PAID))],
      ],
      [table("view", all(SMALL, PAID))],
    ],
    [
      "the level mine, the policy theirs",
      [[RULE], [table("query", all(SPAIN))], [table("view", all(SPAIN, PAID))]],
      [table("query", all(SPAIN, PAID))],
    ],
    [
      "each their own grant",
      [
        [source("view")],
        [source("view"), table("none")],
        [source("view"), table("view", PAID, "orders")],
      ],
      [source("view"), table("none"), table("view", PAID, "orders")],
    ],
  ];
  it.each(CASES)("%s", (_, three, merged) => {
    const { held, clashes } = merge(three);
    expect(clashes).toEqual([]);
    expect(sorted(held.values())).toEqual(sorted(merged));
  });
});

describe("a part both changed differently is asked, each version whole in what it comes to", () => {
  const kinds = (clashes: readonly Clash<DataGrant>[]) => clashes.map(({ kind }) => kind);
  const CASES: [
    what: string,
    three: Three,
    kind: string,
    mine: DataGrant[],
    theirs: DataGrant[],
  ][] = [
    [
      "one condition, and theirs beside it kept with either",
      [
        [table("view", all(SPAIN))],
        [table("view", all(ITALY))],
        [table("view", all(FRANCE, PAID))],
      ],
      "condition",
      [table("view", all(ITALY, PAID))],
      [table("view", all(FRANCE, PAID))],
    ],
    [
      "a condition I changed and they removed",
      [[table("view", all(SPAIN))], [table("view", all(ITALY))], [table("view")]],
      "condition",
      [table("view", all(ITALY))],
      [table("view")],
    ],
    [
      "the level",
      [[table("none")], [table("query")], [table("view", all(PAID))]],
      "level",
      [table("query", all(PAID))],
      [table("view", all(PAID))],
    ],
    [
      "a grant I removed and they changed",
      [[table("view", all(SPAIN))], [], [table("view", all(SPAIN, PAID))]],
      "grant",
      [],
      [table("view", all(SPAIN, PAID))],
    ],
    [
      "a table I closed and they limited further",
      [[table("view", all(SPAIN))], [table("none")], [table("view", all(SPAIN, PAID))]],
      "grant",
      [table("none")],
      [table("view", all(SPAIN, PAID))],
    ],
    [
      "the whole source, given by one and taken by the other",
      [[source("view")], [source("query", true)], []],
      "grant",
      [source("query", true)],
      [],
    ],
    [
      "a policy that is not a plain list, whole",
      [
        [table("view", join("or", SPAIN, PAID))],
        [table("view", join("or", ITALY, PAID))],
        [table("view", all(join("or", SPAIN, PAID), SMALL))],
      ],
      "policy",
      [table("view", join("or", ITALY, PAID))],
      [table("view", all(join("or", SPAIN, PAID), SMALL))],
    ],
  ];
  it.each(CASES)("%s", (_, three, kind, mine, theirs) => {
    expect(kinds(merge(three).clashes)).toEqual([kind]);
    expect(sorted(chosen(three, "mine"))).toEqual(sorted(mine));
    expect(sorted(chosen(three, "theirs"))).toEqual(sorted(theirs));
  });
});

describe("what gives more together than either did is asked", () => {
  const LISTS: [what: string, three: Three, both: DataGrant[]][] = [
    [
      "each removed another condition, and none is left",
      [[table("view", all(SPAIN, PAID))], [table("view", PAID)], [table("view", SPAIN)]],
      [table("view")],
    ],
    [
      "each changed another condition",
      [
        [table("view", all(SPAIN, PAID))],
        [table("view", all(ITALY, PAID))],
        [table("view", all(SPAIN, OPEN))],
      ],
      [table("view", all(ITALY, OPEN))],
    ],
    [
      "one raised the level, the other let go of the policy",
      [[table("view", SPAIN)], [table("query", SPAIN)], [table("view")]],
      [table("query")],
    ],
    [
      "one gave the source, the other removed what kept a table from it",
      [[table("none")], [source("query"), table("none")], []],
      [source("query")],
    ],
    [
      "each removed another grant that kept SQL from the group",
      [
        [source("query", true), table("view"), table("view", undefined, "orders")],
        [source("query", true), table("view", undefined, "orders")],
        [source("query", true), table("view")],
      ],
      [source("query", true)],
    ],
  ];
  it.each(LISTS)("%s", (_, three, both) => {
    const { held, clashes } = merge(three);
    expect(clashes.map(({ kind }) => kind)).toEqual(["together"]);
    // Not decided yet, it is nothing the other did not save.
    expect(sorted(held.values())).toEqual(sorted(three[2]));
    expect(sorted(chosen(three, "mine"))).toEqual(sorted(three[1]));
    expect(sorted(chosen(three, "theirs"))).toEqual(sorted(three[2]));
    expect(sorted(chosen(three, "both"))).toEqual(sorted(both));
  });
});

describe("a group is judged with what everyone has", () => {
  const to = (groupId: string, grant: DataGrant): DataGrant => ({ ...grant, groupId });
  const everyone = (grant: DataGrant) => to(EVERYONE_GROUP_ID, grant);
  const SALES = "01a24000-0000-7000-8000-0000000000a3";
  /** Everyone sees all but the customers, of whom each of `groups` sees some: I raise theirs, the other opens the table. */
  const raisedAndOpened = (...groups: string[]): Three => {
    const wide = everyone(source("view"));
    const closed = everyone(table("none"));
    const limited = groups.map((id) => to(id, table("view", SPAIN)));
    const raised = groups.map((id) => to(id, table("query", SPAIN)));
    return [
      [wide, closed, ...limited],
      [wide, closed, ...raised],
      [wide, ...limited],
    ];
  };

  it("asks where the level of its own grant and the rows of Everyone's come together", () => {
    const three = raisedAndOpened(GROUP);
    const { held, clashes } = merge(three);
    expect(clashes).toMatchObject([
      {
        kind: "together",
        groupIds: [GROUP],
        reach: [
          {
            on: { kind: "table", tableId: "customers" },
            gets: {
              mine: { level: "query", rows: [SPAIN] },
              theirs: { level: "view", rows: "all" },
              both: { level: "query", rows: "all" },
            },
          },
        ],
      },
    ]);
    expect(sorted(held.values())).toEqual(sorted(three[2]));
    expect(sorted(chosen(three, "mine"))).toEqual(sorted(three[1]));
    expect(sorted(chosen(three, "both"))).toEqual(
      sorted([everyone(source("view")), table("query", SPAIN)]),
    );
  });

  it("asks once of the groups that one grant of Everyone's gives more", () => {
    const { clashes } = merge(raisedAndOpened(GROUP, SALES));
    expect(clashes).toMatchObject([{ kind: "together", groupIds: [GROUP, SALES] }]);
  });

  it("asks of SQL only where what they may do in it differs", () => {
    // Both tables lose what kept them below the source; Everyone builds on both already.
    const three = (native: boolean): Three => {
      const wide = [
        source("query", native),
        ...["customers", "orders"].map((id) => everyone(table("query", undefined, id))),
      ];
      const orders = table("view", undefined, "orders");
      return [
        [...wide, table("view"), orders],
        [...wide, table("query"), orders],
        [...wide, table("view"), table("query", undefined, "orders")],
      ];
    };
    expect(merge(three(false)).clashes).toEqual([]);
    expect(merge(three(true)).clashes).toMatchObject([
      {
        kind: "together",
        reach: [{ on: "sql", gets: { mine: "see", theirs: "see", both: "write" } }],
      },
    ]);
  });

  it("asks of Everyone alone what everyone gets by its own grants", () => {
    const { clashes } = merge([
      [table("none"), everyone(table("view", all(SPAIN, PAID)))],
      [table("none"), everyone(table("view", PAID))],
      [table("none"), everyone(table("view", SPAIN))],
    ]);
    expect(clashes).toMatchObject([{ kind: "together", groupIds: [EVERYONE_GROUP_ID], reach: [] }]);
  });

  it("gives nobody more than both versions unasked, whatever the two changed", () => {
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 256) % below;
    };
    const SCHEMAS = new Map([
      ["customers", "sales"],
      ["orders", "sales"],
      ["visits", "web"],
    ]);
    const schemaOf = (id: string) => SCHEMAS.get(id) ?? null;
    const SCOPES: DataScope[] = [
      { kind: "source" },
      { kind: "schema", schema: "sales" },
      ...[...SCHEMAS.keys()].map((tableId) => ({ kind: "table" as const, tableId })),
    ];
    const PEOPLE = [EVERYONE_GROUP_ID, GROUP, SALES];
    const pick = <V>(from: readonly V[]) => from[random(from.length)] as V;
    const changed = (grants: DataGrant[]): DataGrant[] => {
      const next = grantMap(grants, dataKey);
      for (let left = 1 + random(6); left > 0; left--) {
        const scope = pick(SCOPES);
        const level = pick(["none", "view", "query"] as const);
        const rule =
          scope.kind === "table" && level !== "none"
            ? policyOf([SPAIN, PAID, SMALL].filter(() => random(2) === 0))
            : undefined;
        const grant = { ...to(pick(PEOPLE), table(level, rule)), scope };
        if (random(3) === 0) next.delete(dataKey(grant));
        else next.set(dataKey(grant), grant);
      }
      return [...next.values()];
    };
    let asked = 0;
    for (let time = 0; time < 2000; time++) {
      const base = changed(changed([]));
      const versions = [changed(base), changed(base)] as const;
      const [mine, theirs] = versions;
      const choices = new Map<string, Side>();
      const three = { base, mine, theirs };
      const merged = () =>
        mergeDataGrants(
          {
            base: grantMap(base, dataKey),
            mine: grantMap(mine, dataKey),
            theirs: grantMap(theirs, dataKey),
            choices,
            isGone: () => false,
          },
          schemaOf,
        );
      let now = merged();
      for (let open = now.clashes; open.length > 0; ) {
        for (const { id, kind } of open) {
          if (kind === "together") asked += 1;
          choices.set(id, pick(["mine", "theirs"] as const));
        }
        now = merged();
        open = now.clashes.filter(({ id }) => !choices.has(id));
      }
      const held = [...now.held.values()];
      const places = { tables: SCHEMAS, schemas: new Map(), tableCount: 99 };
      const tables = decidingTables([...held, ...mine, ...theirs], SOURCE, places);
      for (const groupId of PEOPLE) {
        const people = new Set([EVERYONE_GROUP_ID, groupId]);
        for (const place of tables) {
          const get = (grants: readonly DataGrant[]) =>
            resolveTableAccess(new DataGrantIndex(grants), people, SOURCE, place);
          const isMore = versions.every((each) => !givesAtMost(get(held), get(each)));
          if (isMore) expect.fail(JSON.stringify({ ...three, held, groupId, place }));
        }
      }
    }
    expect(asked).toBeGreaterThan(20);
  });
});

it("keeps a change to a group that is gone as it is, to be told, and asks nothing of it", () => {
  const to = (level: DataGrant["level"]) => ({ ...table(level), groupId: OTHER });
  const { held, clashes } = merge([[to("view")], [to("query")], []]);
  expect(clashes).toEqual([]);
  expect([...held.values()]).toEqual([to("query")]);
});

describe("grants on collections", () => {
  const on = (collectionId: string, level: ContentGrant["level"]): ContentGrant => ({
    groupId: GROUP,
    collectionId,
    level,
  });
  type Content = [base: ContentGrant[], mine: ContentGrant[], theirs: ContentGrant[]];
  const mergeContent = ([base, mine, theirs]: Content) =>
    mergeContentGrants(
      {
        base: grantMap(base, contentKey),
        mine: grantMap(mine, contentKey),
        theirs: grantMap(theirs, contentKey),
        choices: new Map(),
        isGone: () => false,
      },
      (id) => (id === "root" ? ["root"] : [id, "root"]),
    );

  it("are each one part", () => {
    const { held, clashes } = mergeContent([
      [on("root", "view")],
      [on("root", "view"), on("sales", "edit")],
      [on("root", "none")],
    ]);
    expect(clashes).toEqual([]);
    expect(sorted(held.values())).toEqual(sorted([on("root", "none"), on("sales", "edit")]));
  });

  it("are asked where both changed one, and where together they open what each kept closed", () => {
    const both = mergeContent([[on("root", "view")], [on("root", "edit")], [on("root", "none")]]);
    expect(both.clashes.map(({ kind }) => kind)).toEqual(["grant"]);
    const together = mergeContent([
      [on("sales", "none")],
      [on("root", "view"), on("sales", "none")],
      [],
    ]);
    expect(together.clashes.map(({ kind }) => kind)).toEqual(["together"]);

    // Everyone's grants count for the group's people, and what they alone open is asked of Everyone.
    const every = (grant: ContentGrant) => ({ ...grant, groupId: EVERYONE_GROUP_ID });
    const known = mergeContent([
      [every(on("root", "view")), on("sales", "none")],
      [every(on("root", "view")), on("root", "view"), on("sales", "none")],
      [],
    ]);
    expect(known.clashes).toEqual([]);
    const opened = mergeContent([
      [on("sales", "none"), every(on("sales", "none"))],
      [on("sales", "none"), every(on("sales", "none")), every(on("root", "view"))],
      [on("sales", "none")],
    ]);
    expect(opened.clashes).toMatchObject([{ kind: "together", groupIds: [EVERYONE_GROUP_ID] }]);
  });
});
