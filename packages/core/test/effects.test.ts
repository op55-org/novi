import { describe, expect, it } from "vitest";
import {
  attr,
  call,
  col,
  type DataGrant,
  decidingTables,
  EVERYONE_GROUP_ID,
  type GrantChangeEffect,
  type GrantedPlaces,
  type GroupOverlap,
  grantChangeEffect,
  groupGrantAt,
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
          grantChangeEffect(
            [...others, ...change.before],
            [...others, ...change.after],
            sales,
            source,
            tables,
            wider.overlap,
          ),
        ).toEqual(wider.effect);
      });
    }
    it(`${change.kind}, with no wider grant anywhere`, () => {
      expect(
        grantChangeEffect(change.before, change.after, sales, source, tables, {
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
    expect(grantChangeEffect(before, after, sales, source, tables, undefined)).toEqual({
      kind: "own",
    });
  });

  it("does not count a wider group that gives less than the change does", () => {
    // Everyone sees saved questions; Sales may now build on Orders: that is new for Sales.
    const others = [grant(EVERYONE_GROUP_ID, wholeSource, "view")];
    const effect = grantChangeEffect(
      [...others],
      [...others, grant(sales, onOrders, "query")],
      sales,
      source,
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
    const effect = grantChangeEffect(
      [...others, grant(sales, wholeSource, "query")],
      [
        ...others,
        grant(sales, wholeSource, "query"),
        grant(sales, onOrders, "query", { rowPolicy: policy }),
      ],
      sales,
      source,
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

  /** What was tried of changes: that no two are the same, and how many did what to a grant of Sales's. */
  function trials() {
    const seen = new Set<string>();
    const did = { removed: 0, changed: 0, added: 0 };
    const place = (each: DataGrant) => JSON.stringify(each.scope);
    return {
      did,
      distinct: () => seen.size,
      note(before: DataGrant[], after: DataGrant[]) {
        seen.add(JSON.stringify([before, after]));
        const held = (grants: DataGrant[]) =>
          new Map(
            grants.flatMap((each) =>
              each.groupId === sales ? [[place(each), JSON.stringify(each)] as const] : [],
            ),
          );
        const [had, has] = [held(before), held(after)];
        for (const [at, each] of had) {
          if (!has.has(at)) did.removed += 1;
          else if (has.get(at) !== each) did.changed += 1;
        }
        for (const at of has.keys()) if (!had.has(at)) did.added += 1;
      },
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

  it("decides as every table does, over many changes", () => {
    const pick = random(7);
    const tried = trials();
    for (let round = 0; round < 2000; round += 1) {
      const others = grantsFrom(pick).filter((each) => each.groupId !== sales);
      const before = [...others, ...grantsFrom(pick).filter((each) => each.groupId === sales)];
      const after = [...others, ...grantsFrom(pick).filter((each) => each.groupId === sales)];
      const named = [...before, ...after].flatMap((each) =>
        each.scope.kind === "table" ? [each.scope.tableId] : [],
      );
      const places = placesOf(
        catalog.filter((table) => named.includes(table.tableId)),
        counts,
      );
      const deciding = decidingTables([...before, ...after], source, places);
      expect(
        grantChangeEffect(before, after, sales, source, deciding, overlap),
        JSON.stringify({ before, after }),
      ).toEqual(grantChangeEffect(before, after, sales, source, catalog, overlap));
      tried.note(before, after);
    }
    expect(tried.distinct()).toBe(2000);
    for (const times of Object.values(tried.did)) expect(times).toBeGreaterThan(500);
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

  it("is what the access rules give, whichever of a group's grants change", () => {
    const pick = random(11);
    const tried = trials();
    const kinds = new Set<string>();
    for (let round = 0; round < 2000; round += 1) {
      const before = grantsFrom(pick);
      // Some of Sales's grants go, one changes its level, and one of its places gets its first.
      const after = before.flatMap((each) => {
        if (each.groupId !== sales || pick(2) === 0) return [each];
        return pick(2) === 0 ? [] : [grant(sales, each.scope, levels[pick(3)] ?? "none")];
      });
      const added = grantsFrom(pick).find(
        (each) =>
          each.groupId === sales &&
          !after.some(
            (held) =>
              held.groupId === sales && JSON.stringify(held.scope) === JSON.stringify(each.scope),
          ),
      );
      if (added && pick(2) === 0) after.push(added);
      const effect = grantChangeEffect(before, after, sales, source, catalog, overlap);
      expect(effect, JSON.stringify({ before, after })).toEqual(asDefined(before, after));
      kinds.add(effect.kind);
      tried.note(before, after);
    }
    expect([...kinds].sort()).toEqual(["changes", "nothing", "own", "some"]);
    // Each kind of edit, over and over, and never the same change twice.
    expect(tried.distinct()).toBe(2000);
    for (const times of Object.values(tried.did)) expect(times).toBeGreaterThan(500);
  });

  it("goes over a source's grants once for each exception judged, not once for each table", () => {
    /** Times a grant's group is looked at while each group's exception is judged, as a page of them is. */
    function looksFor(groupCount: number): number {
      let looks = 0;
      const counted = (groupId: string, scope: DataGrant["scope"], level: DataGrant["level"]) => ({
        datasourceId: source,
        scope,
        level,
        get groupId() {
          looks += 1;
          return groupId;
        },
      });
      const each = Array.from({ length: groupCount }, (_, n) => n);
      const grants = each.flatMap((n) => [
        counted(`g-${n}`, { kind: "schema", schema: `s-${n % 10}` }, "view"),
        counted(`g-${n}`, { kind: "table", tableId: `t-${n}` }, "query"),
      ]);
      const places: GrantedPlaces = {
        tables: new Map(each.map((n) => [`t-${n}`, `s-${n % 10}`])),
        schemas: new Map(each.map((n) => [`s-${n % 10}`, 100])),
        tableCount: 2000,
      };
      for (const n of each) {
        const before = grants.filter((_, at) => at !== n * 2 + 1);
        const effect = grantChangeEffect(
          before,
          grants,
          `g-${n}`,
          source,
          decidingTables([...before, ...grants], source, places),
          undefined,
        );
        expect(effect).toEqual({ kind: "changes" });
      }
      return looks / (groupCount * grants.length);
    }
    // Looks at each grant for each exception: as many with four times the grants. Two find the
    // group's own, before and after; deciding among every group's, or on every table, adds more
    // than the few its own take.
    const few = looksFor(20);
    expect(looksFor(80)).toBeLessThanOrEqual(few);
    expect(few).toBeLessThan(4);
  });

  /** Changes each stand-in decides: what they do shows only on tables no grant names. */
  const DECIDED_BY_STAND_INS: { kind: string; before: DataGrant[]; after: DataGrant[] }[] = [
    {
      // The source's level stays none: the exception on t-a1 lowers it before and after.
      kind: "the rest of the tables, through the source's grant",
      before: [
        grant(sales, wholeSource, "query"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
      after: [
        grant(sales, wholeSource, "view"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
    },
    {
      kind: "a schema's tables no grant names, through its grant",
      before: [
        grant(sales, wholeSource, "query"),
        grant(sales, { kind: "schema", schema: "b" }, "query"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
      after: [
        grant(sales, wholeSource, "query"),
        grant(sales, { kind: "schema", schema: "b" }, "view"),
        grant(sales, { kind: "table", tableId: "t-a1" }, "none"),
      ],
    },
  ];

  for (const change of DECIDED_BY_STAND_INS) {
    it(`decides a change to ${change.kind} as every table does`, () => {
      const all = [...change.before, ...change.after];
      const places = placesOf(
        catalog.filter((table) =>
          all.some((each) => each.scope.kind === "table" && each.scope.tableId === table.tableId),
        ),
        counts,
      );
      const effect = grantChangeEffect(
        change.before,
        change.after,
        sales,
        source,
        catalog,
        overlap,
      );
      expect(effect).toEqual({ kind: "changes" });
      expect(
        grantChangeEffect(
          change.before,
          change.after,
          sales,
          source,
          decidingTables(all, source, places),
          overlap,
        ),
      ).toEqual(effect);
    });
  }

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
