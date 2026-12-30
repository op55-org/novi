import {
  attr,
  call,
  col,
  type DataGrant,
  DataGrantIndex,
  EVERYONE_GROUP_ID,
  resolveGroupSourceAccess,
  resolveSourceAccess,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  changesBetween,
  dataKey,
  grantMap,
} from "../../../src/features/admin/permissions/draft.ts";
import {
  type SqlChange,
  sqlChanges,
  sqlLine,
} from "../../../src/features/admin/permissions/sql.ts";

/**
 * The line under a group's sentence on a source, for each setting of the
 * group against each of Everyone's, whom its people are all in. The
 * sentence is the group's own setting; the line is what follows from it.
 */

const SOURCE = { id: "warehouse", name: "Warehouse" };
const SUPPORT = { id: "support", name: "Support" };

type Setting = (groupId: string) => DataGrant[];
const grant = (
  groupId: string,
  scope: DataGrant["scope"],
  rest: Pick<DataGrant, "level"> & Partial<DataGrant>,
): DataGrant => ({ groupId, datasourceId: SOURCE.id, scope, ...rest });

/** What may be chosen for a whole source, and what may differ on one table of it. */
const CHOICES = {
  sees: { level: "view" },
  builds: { level: "query" },
  writes: { level: "query", native: true },
} as const;
const DIFFERS = {
  "only sees a table": { level: "view" },
  "a table closed": { level: "none" },
  "rows limited": { level: "query", rowPolicy: call("=", [col("country"), attr("country")]) },
} as const;

const setting =
  (choice?: keyof typeof CHOICES, differs?: keyof typeof DIFFERS): Setting =>
  (groupId) => [
    ...(choice ? [grant(groupId, { kind: "source" }, CHOICES[choice])] : []),
    ...(differs ? [grant(groupId, { kind: "table", tableId: "orders" }, DIFFERS[differs])] : []),
  ];

/** Everyone's settings: what it gives on the whole source is nothing, seeing SQL, or writing it. */
const EVERYONE = {
  nothing: setting(),
  sees: setting("sees"),
  builds: setting("builds"),
  "builds, a table closed": setting("builds", "a table closed"),
  writes: setting("writes"),
  "writes, only sees a table": setting("writes", "only sees a table"),
  "writes, rows limited": setting("writes", "rows limited"),
};

const CANNOT = "Cannot see questions written in SQL on Warehouse.";
const TABLE = "Different access to a table takes away writing SQL.";
const TABLE_BOTH =
  "Different access to a table takes away writing SQL and seeing questions written in it.";
const POLICY = "A row policy takes away writing SQL.";
const POLICY_BOTH = "A row policy takes away writing SQL and seeing questions written in it.";
const because = (can: string) =>
  `Everyone ${can} on Warehouse, and everyone in Support is in Everyone.`;
const SEES = "Can still see questions written in SQL";
const STILL_SEES = `${SEES}: ${because("can see saved questions")}`;
const STILL_SEES_BUILDS = `${SEES}: ${because("can build questions")}`;
const STILL_SEES_WRITES = `${SEES}: ${because("can build questions and write SQL")}`;
const STILL_WRITES = `Can still write SQL: ${because("can build questions and write SQL")}`;

// The lines of one setting of the group, in the order of `EVERYONE`'s settings.
const nothing = Array.from(Object.keys(EVERYONE), () => null);
/** Without writing SQL, a table closed and rows limited come to the same. */
const closed = [
  CANNOT,
  STILL_SEES,
  STILL_SEES_BUILDS,
  CANNOT,
  STILL_SEES_WRITES,
  STILL_SEES_BUILDS,
  CANNOT,
];
const LINES: [string, Setting, (string | null)[]][] = [
  ["nothing", setting(), nothing],
  ["nothing but a table", setting(undefined, "only sees a table"), nothing],
  ["sees", setting("sees"), nothing],
  ["sees, a table closed", setting("sees", "a table closed"), closed],
  ["builds", setting("builds"), nothing],
  ["builds, only sees a table", setting("builds", "only sees a table"), nothing],
  ["builds, a table closed", setting("builds", "a table closed"), closed],
  ["builds, rows limited", setting("builds", "rows limited"), closed],
  ["writes", setting("writes"), nothing],
  [
    "writes, only sees a table",
    setting("writes", "only sees a table"),
    [TABLE, TABLE, TABLE, TABLE, STILL_WRITES, TABLE, TABLE],
  ],
  [
    "writes, a table closed",
    setting("writes", "a table closed"),
    [TABLE_BOTH, TABLE, TABLE, TABLE_BOTH, STILL_WRITES, TABLE, TABLE_BOTH],
  ],
  [
    "writes, rows limited",
    setting("writes", "rows limited"),
    [POLICY_BOTH, POLICY, POLICY, POLICY_BOTH, STILL_WRITES, POLICY, POLICY_BOTH],
  ],
];

const PAIRS = LINES.flatMap(([group, own, lines]) =>
  Object.entries(EVERYONE).map(([everyone, wider], at) => ({
    group,
    everyone,
    grants: [...wider(EVERYONE_GROUP_ID), ...own(SUPPORT.id)],
    line: lines[at],
  })),
);
const lineOf = (grants: readonly DataGrant[], group = SUPPORT) =>
  sqlLine(grants, { group, source: SOURCE, everyone: "Everyone" });

describe("the line on SQL under a group's sentence", () => {
  it.each(PAIRS)("where it $group and Everyone $everyone", ({ grants, line }) => {
    expect(lineOf(grants)).toBe(line);
  });

  it.each(PAIRS)(
    "is what one of its people may do, where it $group and Everyone $everyone",
    ({ grants }) => {
      const line = lineOf(grants) ?? "";
      // As the server decides it for someone in both.
      const person = resolveSourceAccess(
        grants,
        new Set([SUPPORT.id, EVERYONE_GROUP_ID]),
        SOURCE.id,
      );
      if (/takes away writing SQL/.test(line)) expect(person.native).toBe(false);
      if (/seeing questions|^Cannot see/.test(line)) expect(person.level).toBe("none");
      if (/^Can still write/.test(line)) expect(person.native).toBe(true);
      if (/^Can still see/.test(line)) expect(person.level).not.toBe("none");
      // And where something the group's own choice gives is gone for them, the line is there.
      const [own] = grants.filter((one) => one.groupId === SUPPORT.id);
      if (own?.scope.kind !== "source") return;
      if (own.native && !person.native) expect(line).toMatch(/takes away writing SQL/);
      if (person.level === "none") expect(line).toMatch(/seeing questions|^Cannot see/);
    },
  );

  it("is Everyone's own under Everyone's sentence", () => {
    const everyone = { id: EVERYONE_GROUP_ID, name: "Everyone" };
    const grants = setting("writes", "a table closed")(EVERYONE_GROUP_ID);
    expect(lineOf(grants, everyone)).toBe(TABLE_BOTH);
    expect(resolveGroupSourceAccess(grants, EVERYONE_GROUP_ID, SOURCE.id).native).toBe(false);
  });
});

describe("the SQL that changes to grants open or close without saying so", () => {
  const own = (...given: Parameters<typeof setting>) => setting(...given)(SUPPORT.id);
  const every = (...given: Parameters<typeof setting>) => setting(...given)(EVERYONE_GROUP_ID);
  const CASES: [
    what: string,
    saved: DataGrant[],
    proposed: DataGrant[],
    said: [groupId: string, SqlChange][],
  ][] = [
    [
      "a table's exception gone opens writing",
      own("writes", "only sees a table"),
      own("writes"),
      [["support", { was: "see", is: "write", isKept: false }]],
    ],
    [
      "a table closed closes seeing",
      own("builds"),
      own("builds", "a table closed"),
      [["support", { was: "see", is: "none", isKept: false }]],
    ],
    ["no SQL to write", own("builds", "only sees a table"), own("builds"), []],
    ["the choice for the source says it", own("sees"), own("writes"), []],
    [
      "a table keeps writing from the choice for the source, and nothing else changes",
      own("builds", "only sees a table"),
      own("writes", "only sees a table"),
      [["support", { was: "see", is: "see", isKept: true }]],
    ],
    [
      "the choice for the source opens only seeing, for a table",
      own(undefined, "only sees a table"),
      own("writes", "only sees a table"),
      [["support", { was: "none", is: "see", isKept: true }]],
    ],
    [
      "the source is closed around a table",
      own("writes", "only sees a table"),
      own(undefined, "only sees a table"),
      [["support", { was: "see", is: "none", isKept: false }]],
    ],
    [
      "Everyone writes it whatever Support does",
      [...every("writes"), ...own("writes")],
      [...every("writes"), ...own("writes", "a table closed")],
      [],
    ],
    [
      "both get it by Everyone's change, which is said of Everyone",
      [...every("writes", "a table closed"), ...own(undefined, "a table closed")],
      [...every("writes"), ...own(undefined, "only sees a table")],
      [[EVERYONE_GROUP_ID, { was: "none", is: "write", isKept: false }]],
    ],
  ];
  it.each(CASES)("%s", (_, saved, proposed, said) => {
    const changes = changesBetween(grantMap(saved, dataKey), grantMap(proposed, dataKey));
    const [was, is] = [new DataGrantIndex(saved), new DataGrantIndex(proposed)];
    expect([...sqlChanges(was, is, changes, SOURCE.id)]).toEqual(said);
  });
});
