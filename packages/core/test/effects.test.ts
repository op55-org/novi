import { describe, expect, it } from "vitest";
import {
  attr,
  call,
  col,
  type DataGrant,
  EVERYONE_GROUP_ID,
  type GrantChangeEffect,
  type GroupOverlap,
  grantChangeEffect,
  groupGrantAt,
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
