import { describe, expect, it } from "vitest";
import {
  attr,
  call,
  col,
  type DataGrant,
  DataGrantIndex,
  decidingTables,
  EVERYONE_GROUP_ID,
  type GrantChangeEffect,
  type GrantedPlaces,
  type GroupOverlap,
  grantChangeEffect,
  groupGrantAt,
  PlacedTables,
  resolveSourceAccess,
  resolveTableAccess,
} from "../src/index.ts";

/**
 * What a change to one group's grants does to the people in it, against a
 * wider grant in another group that holds all of them, some of them, or
 * none of them: the effect the permissions screens say when a change is
 * saved, and beside a standing exception.
 */

const source = "ds-1";
const sales = "g-sales";
const wide = "g-wide";
const orders = { tableId: "t-orders", schema: "public" };
const customers = { tableId: "t-customers", schema: "public" };
const tables = [orders, customers];
const policy = call("=", [col("region"), attr("region")]);

const grant = (
  groupId: string,
  scope: DataGrant["scope"],
  level: DataGrant["level"],
  extra: Partial<DataGrant> = {},
): DataGrant => ({ groupId, datasourceId: source, scope, level, ...extra });

const onOrders = { kind: "table" as const, tableId: orders.tableId };
const wholeSource = { kind: "source" as const };

/** The effect of the one grant that differs between Sales's grants before and after. */
function effectOf(
  before: readonly DataGrant[],
  after: readonly DataGrant[],
  tables: ConstructorParameters<typeof PlacedTables>[0],
  overlap: GroupOverlap | undefined,
): GrantChangeEffect {
  const only = (these: readonly DataGrant[], those: readonly DataGrant[]) =>
    these.filter((each) => !those.some((other) => JSON.stringify(other) === JSON.stringify(each)));
  const [was, ...more] = only(before, after);
  const [is, ...others] = only(after, before);
  const place = is ?? was;
  if (!place || place.groupId !== sales || more.length + others.length > 0) {
    throw new Error("One grant of Sales's is to differ.");
  }
  return grantChangeEffect(
    new DataGrantIndex(after),
    { place, before: was },
    new PlacedTables(tables),
    overlap,
  );
}

/** Each kind of change to Sales's grants: what Sales had, and what it has after. */
const CHANGES: { kind: string; before: DataGrant[]; after: DataGrant[] }[] = [
  {
    kind: "a level",
    before: [grant(sales, wholeSource, "view")],
    after: [grant(sales, wholeSource, "query")],
  },
  {
    kind: "a table's exception",
    before: [grant(sales, wholeSource, "view")],
    after: [grant(sales, wholeSource, "view"), grant(sales, onOrders, "query")],
  },
  {
    kind: "a row policy",
    before: [grant(sales, wholeSource, "view"), grant(sales, onOrders, "query")],
    after: [
      grant(sales, wholeSource, "view"),
      grant(sales, onOrders, "query", { rowPolicy: policy }),
    ],
  },
  {
    kind: "a native grant",
    before: [grant(sales, wholeSource, "query")],
    after: [grant(sales, wholeSource, "query", { native: true })],
  },
];

/** The wider grant, given to a group that holds all, some, or none of Sales's members. */
const WIDER = (groupId: string) => [grant(groupId, wholeSource, "query", { native: true })];

const OVERLAPS: {
  holds: string;
  groupId: string;
  overlap: GroupOverlap;
  effect: GrantChangeEffect;
}[] = [
  {
    holds: "Everyone, who holds every member",
    groupId: EVERYONE_GROUP_ID,
    overlap: { groupId: sales, within: [], sharing: [] },
    effect: { kind: "nothing", groupId: EVERYONE_GROUP_ID },
  },
  {
    holds: "another group that holds every member",
    groupId: wide,
    overlap: { groupId: sales, within: [wide], sharing: [] },
    effect: { kind: "nothing", groupId: wide },
  },
  {
    holds: "another group that holds some of them",
    groupId: wide,
    overlap: { groupId: sales, within: [], sharing: [wide] },
    effect: { kind: "some", groupIds: [wide] },
  },
  {
    holds: "another group that holds none of them",
    groupId: wide,
    overlap: { groupId: sales, within: [], sharing: [] },
    effect: { kind: "changes" },
  },
];

describe("what a change to a group's grants does", () => {
  for (const change of CHANGES) {
    for (const wider of OVERLAPS) {
      it(`${change.kind}, against a wider grant in ${wider.holds}`, () => {
        const others = WIDER(wider.groupId);
        expect(
          effectOf(
            [...others, ...change.before],
            [...others, ...change.after],
            tables,
            wider.overlap,
          ),
        ).toEqual(wider.effect);
      });
    }
    it(`${change.kind}, with no wider grant anywhere`, () => {
      expect(
        effectOf(change.before, change.after, tables, {
          groupId: sales,
          within: [wide],
          sharing: [],
        }),
      ).toEqual({ kind: "changes" });
    });
  }

  it("changes nothing for anyone when the group's own wider grant gives the same", () => {
    const before = [grant(sales, wholeSource, "query")];
    const after = [...before, grant(sales, onOrders, "query")];
    expect(effectOf(before, after, tables, undefined)).toEqual({
      kind: "own",
    });
  });

  it("does not count a wider group that gives less than the change does", () => {
    // Everyone sees saved questions; Sales may now build on Orders: that is new for Sales.
    const others = [grant(EVERYONE_GROUP_ID, wholeSource, "view")];
    const effect = effectOf(
      others,
      [...others, grant(sales, onOrders, "query")],
      tables,
      undefined,
    );
    expect(effect).toEqual({ kind: "changes" });
  });

  it("does not count a wider group whose every row is limited by its own policy", () => {
    // Everyone builds on Orders but only its own rows: a policy for Sales still changes what it sees.
    const others = [
      grant(EVERYONE_GROUP_ID, wholeSource, "query"),
      grant(EVERYONE_GROUP_ID, onOrders, "query", {
        rowPolicy: call("=", [col("id"), attr("id")]),
      }),
    ];
    const effect = effectOf(
      [...others, grant(sales, wholeSource, "query")],
      [
        ...others,
        grant(sales, wholeSource, "query"),
        grant(sales, onOrders, "query", { rowPolicy: policy }),
      ],
      tables,
      undefined,
    );
    expect(effect).toEqual({ kind: "changes" });
  });

  it("names the wider group's grant that decides at the place changed", () => {
    const grants = [
      grant(EVERYONE_GROUP_ID, wholeSource, "query"),
      grant(EVERYONE_GROUP_ID, { kind: "schema", schema: "public" }, "view"),
    ];
    expect(groupGrantAt(grants, EVERYONE_GROUP_ID, source, onOrders, "public")).toEqual(grants[1]);
    expect(groupGrantAt(grants, EVERYONE_GROUP_ID, source, wholeSource, null)).toEqual(grants[0]);
    expect(groupGrantAt(grants, wide, source, onOrders, "public")).toBeUndefined();
  });
});

describe("the tables that decide a change, without every table", () => {
  /**
   * A source whose schemas hold one table, two, and none, with a table in
   * no schema: so a schema's every table can be named by grants, a schema
   * can hold nothing, and every table can be in a schema a grant names.
   */
  const catalog = [
    { tableId: "t-a1", schema: "a" },
    { tableId: "t-b1", schema: "b" },
    { tableId: "t-b2", schema: "b" },
    { tableId: "t-x", schema: null },
  ];
  const schemaNames = ["a", "b", "c"];
  const groups = [sales, wide, "g-other", EVERYONE_GROUP_ID];
  const levels: DataGrant["level"][] = ["none", "view", "query"];
  const overlap: GroupOverlap = { groupId: sales, within: [wide], sharing: ["g-other"] };

  /**
   * A small seeded generator (xorshift, 32 bits), so a failure names grants
   * that can be read again: it repeats only after 2^32 - 1 choices, and a
   * choice among few is as good as one among many.
   */
  function random(seed: number) {
    let state = seed;
    return (n: number) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % n;
    };
  }

  function grantsFrom(pick: (n: number) => number): DataGrant[] {
    const scopes: DataGrant["scope"][] = [
      wholeSource,
      ...schemaNames.map((schema) => ({ kind: "schema" as const, schema })),
      ...catalog.map((table) => ({ kind: "table" as const, tableId: table.tableId })),
      { kind: "table", tableId: "t-gone" },
    ];
    const out: DataGrant[] = [];
    for (const groupId of groups) {
      for (const scope of scopes) {
        if (pick(3) !== 0) continue;
        const level = levels[pick(3)] ?? "none";
        const extra: Partial<DataGrant> =
          scope.kind === "table" && level !== "none" && pick(3) === 0
            ? { rowPolicy: policy }
            : scope.kind === "source" && level === "query" && pick(2) === 0
              ? { native: true }
              : {};
        out.push(grant(groupId, scope, level, extra));
      }
    }
    return out;
  }

  function placesOf(tables: typeof catalog, counts: Map<string, number>): GrantedPlaces {
    return {
      tables: new Map(tables.map((table) => [table.tableId, table.schema])),
      schemas: counts,
      tableCount: catalog.length,
    };
  }

  const counts = new Map(
    schemaNames.map((schema) => [
      schema,
      catalog.filter((table) => table.schema === schema).length,
    ]),
  );

  /** Sales's grant on one place set, changed, or taken away, among random grants; the same every run. */
  function changesFrom(seed: number, rounds: number) {
    const pick = random(seed);
    const seen = new Set<string>();
    const did = { removed: 0, changed: 0, added: 0 };
    const changes = [];
    while (changes.length < rounds) {
      const before = grantsFrom(pick);
      const next = grantsFrom(pick).filter((each) => each.groupId === sales);
      const is = next[pick(next.length || 1)];
      if (!is) continue;
      const at = (each: DataGrant) =>
        each.groupId === sales && JSON.stringify(each.scope) === JSON.stringify(is.scope);
      const was = before.find(at);
      const others = before.filter((each) => !at(each));
      const removed = was !== undefined && pick(2) === 0;
      const after = removed ? others : [...others, is];
      const text = JSON.stringify([before, after]);
      if (seen.has(text) || JSON.stringify(was) === JSON.stringify(is)) continue;
      seen.add(text);
      did[removed ? "removed" : was ? "changed" : "added"] += 1;
      changes.push({ before, after, change: { place: is, before: was } });
    }
    // Each kind of edit, over and over.
    for (const times of Object.values(did)) expect(times).toBeGreaterThan(rounds / 10);
    return changes;
  }

  it("decides as every table does, over many changes", () => {
    for (const { before, after, change } of changesFrom(7, 2000)) {
      const named = [...before, ...after].flatMap((each) =>
        each.scope.kind === "table" ? [each.scope.tableId] : [],
      );
      const places = placesOf(
        catalog.filter((table) => named.includes(table.tableId)),
        counts,
      );
      const deciding = decidingTables([...before, ...after], source, places);
      const index = new DataGrantIndex(after);
      expect(
        grantChangeEffect(index, change, new PlacedTables(deciding), overlap),
        JSON.stringify({ before, after }),
      ).toEqual(grantChangeEffect(index, change, new PlacedTables(catalog), overlap));
    }
  });

  /**
   * The effect as its words say it: what a member has in the group, and in
   * it and one other, on the source and on every table, before and after.
   */
  function asDefined(before: DataGrant[], after: DataGrant[]): GrantChangeEffect {
    const access = (grants: DataGrant[], groupIds: string[]) => [
      resolveSourceAccess(grants, new Set(groupIds), source),
      ...catalog.map((table) => resolveTableAccess(grants, new Set(groupIds), source, table)),
    ];
    const same = (...groupIds: string[]) =>
      JSON.stringify(access(before, groupIds)) === JSON.stringify(access(after, groupIds));
    if (same(sales)) return { kind: "own" };
    const whole = [EVERYONE_GROUP_ID, ...overlap.within].find((other) => same(sales, other));
    if (whole !== undefined) return { kind: "nothing", groupId: whole };
    const groupIds = overlap.sharing.filter((other) => same(sales, other));
    return groupIds.length > 0 ? { kind: "some", groupIds } : { kind: "changes" };
  }

  it("is what the access rules give, whichever of a group's grants changes", () => {
    const kinds = new Set<string>();
    for (const { before, after, change } of changesFrom(11, 2000)) {
      const effect = grantChangeEffect(
        new DataGrantIndex(after),
        change,
        new PlacedTables(catalog),
        overlap,
      );
      expect(effect, JSON.stringify({ before, after })).toEqual(asDefined(before, after));
      kinds.add(effect.kind);
    }
    expect([...kinds].sort()).toEqual(["changes", "nothing", "own", "some"]);
  });

  it.each([
    { given: "an exception in each of many groups", groupOf: (n: number) => `g-${n}` },
    { given: "a policy on every table in one group", groupOf: () => sales },
  ])("judges $given by its own place, however many there are", ({ groupOf }) => {
    /** Times a grant's place or a table's is looked at for each exception, while all are judged, as a page does. */
    function looksFor(count: number): number {
      let looks = 0;
      const each = Array.from({ length: count }, (_, n) => n);
      const exceptions = each.map((n) => ({
        ...grant(groupOf(n), wholeSource, "query", { rowPolicy: policy }),
        get scope() {
          looks += 1;
          return { kind: "table" as const, tableId: `t-${n}` };
        },
      }));
      const givers = [...new Set(each.map(groupOf))];
      const index = new DataGrantIndex([
        ...givers.map((groupId) => grant(groupId, wholeSource, "query", { native: true })),
        ...exceptions,
      ]);
      const tables = new PlacedTables(
        each.map((n) => ({
          tableId: `t-${n}`,
          get schema() {
            looks += 1;
            return `s-${n % 10}`;
          },
        })),
      );
      looks = 0;
      for (const place of exceptions) {
        expect(grantChangeEffect(index, { place, before: undefined }, tables, undefined)).toEqual({
          kind: "changes",
        });
      }
      return looks / count;
    }
    expect(looksFor(80)).toBe(looksFor(20));
  });

  it("stands in for a schema only while it holds a table no grant names", () => {
    const onA1 = grant(sales, { kind: "table", tableId: "t-a1" }, "view");
    const onA = grant(sales, { kind: "schema", schema: "a" }, "query");
    const onC = grant(sales, { kind: "schema", schema: "c" }, "query");
    const places = placesOf([catalog[0] as (typeof catalog)[number]], counts);
    expect(decidingTables([onA1, onA, onC], source, places).map((each) => each.tableId)).toEqual([
      "t-a1",
      "\u0000rest",
    ]);
  });

  it("keeps a stand-in where a schema's count is not known", () => {
    const onD = grant(sales, { kind: "schema", schema: "d" }, "query");
    const deciding = decidingTables([onD], source, placesOf([], counts));
    expect(deciding).toEqual([
      { tableId: "\u0000schema\u0000d", schema: "d" },
      { tableId: "\u0000rest", schema: null },
    ]);
  });
});
