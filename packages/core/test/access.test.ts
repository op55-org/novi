import { describe, expect, it } from "vitest";
import {
  attr,
  type ContentGrant,
  ContentGrantIndex,
  type ContentLevel,
  call,
  col,
  type DataGrant,
  DataGrantIndex,
  explainTableAccess,
  grantChangesNothing,
  groupsLiftingPolicy,
  groupsThatCanSee,
  resolveContentLevel,
  resolveGroupSourceAccess,
  resolveSourceAccess,
  resolveTableAccess,
  widerLevel,
} from "../src/index.ts";
import { mulberry32 } from "./random.ts";

const everyone = "g-everyone";
const sales = "g-sales";
const analysts = "g-analysts";
const source = "ds-1";
const orders = { tableId: "t-orders", schema: "public" };
const salaries = { tableId: "t-salaries", schema: "hr" };
const groups = (...ids: string[]) => new Set(ids);
const policy = (attribute: string) => call("=", [col("region"), attr(attribute)]);

const grant = (
  groupId: string,
  scope: DataGrant["scope"],
  level: DataGrant["level"],
  extra: Partial<DataGrant> = {},
): DataGrant => ({ groupId, datasourceId: source, scope, level, ...extra });

describe("resolveContentLevel", () => {
  const root = "c-root";
  const finance = "c-finance";
  const payroll = "c-payroll";
  const grants: ContentGrant[] = [
    { groupId: everyone, collectionId: root, level: "view" },
    { groupId: sales, collectionId: root, level: "edit" },
    { groupId: everyone, collectionId: payroll, level: "none" },
  ];

  it("inherits from the nearest ancestor with a grant, per group", () => {
    expect(resolveContentLevel(grants, groups(everyone), [finance, root])).toBe("view");
    expect(resolveContentLevel(grants, groups(everyone), [payroll, finance, root])).toBe("none");
    expect(resolveContentLevel(grants, groups(everyone), [root])).toBe("view");
  });

  it("takes the most permissive group; none in one group is not a veto", () => {
    expect(resolveContentLevel(grants, groups(everyone, sales), [payroll, finance, root])).toBe(
      "edit",
    );
  });

  it("gives nothing without a grant on the path", () => {
    expect(resolveContentLevel(grants, groups(analysts), [finance, root])).toBe("none");
    expect(resolveContentLevel([], groups(everyone), [root])).toBe("none");
  });
});

describe("resolveTableAccess", () => {
  it("gives nothing by default", () => {
    expect(resolveTableAccess([], groups(everyone), source, orders)).toEqual({
      level: "none",
      rows: [],
    });
    const other = [{ ...grant(everyone, { kind: "source" }, "query"), datasourceId: "ds-2" }];
    expect(resolveTableAccess(other, groups(everyone), source, orders).level).toBe("none");
  });

  it("uses the most specific grant within a group", () => {
    const grants = [
      grant(everyone, { kind: "source" }, "query"),
      grant(everyone, { kind: "schema", schema: "hr" }, "view"),
      grant(everyone, { kind: "table", tableId: salaries.tableId }, "none"),
    ];
    expect(resolveTableAccess(grants, groups(everyone), source, orders).level).toBe("query");
    expect(resolveTableAccess(grants, groups(everyone), source, salaries).level).toBe("none");
    expect(
      resolveTableAccess(grants, groups(everyone), source, { tableId: "t-people", schema: "hr" })
        .level,
    ).toBe("view");
  });

  it("takes the most permissive group", () => {
    const grants = [
      grant(everyone, { kind: "table", tableId: salaries.tableId }, "none"),
      grant(analysts, { kind: "source" }, "query"),
    ];
    expect(resolveTableAccess(grants, groups(everyone), source, salaries).level).toBe("none");
    expect(resolveTableAccess(grants, groups(everyone, analysts), source, salaries)).toEqual({
      level: "query",
      rows: "all",
    });
  });

  it("limits rows only when every group that gives the table has a policy", () => {
    const restricted = grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
      rowPolicy: policy("region"),
    });
    expect(resolveTableAccess([restricted], groups(sales), source, orders)).toEqual({
      level: "view",
      rows: [policy("region")],
    });

    const second = grant(analysts, { kind: "table", tableId: orders.tableId }, "query", {
      rowPolicy: policy("territory"),
    });
    expect(
      resolveTableAccess([restricted, second], groups(sales, analysts), source, orders),
    ).toEqual({
      level: "query",
      rows: [policy("region"), policy("territory")],
    });

    const open = grant(everyone, { kind: "source" }, "view");
    expect(resolveTableAccess([restricted, open], groups(sales, everyone), source, orders)).toEqual(
      {
        level: "view",
        rows: "all",
      },
    );
  });

  it("does not count a group whose grant is none toward rows", () => {
    const grants = [
      grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
        rowPolicy: policy("region"),
      }),
      grant(everyone, { kind: "source" }, "none"),
    ];
    expect(resolveTableAccess(grants, groups(sales, everyone), source, orders).rows).toEqual([
      policy("region"),
    ]);
  });

  it("ignores schema grants for tables without a schema", () => {
    const grants = [grant(everyone, { kind: "schema", schema: "main" }, "query")];
    expect(
      resolveTableAccess(grants, groups(everyone), source, { tableId: "t", schema: null }).level,
    ).toBe("none");
  });
});

describe("resolveSourceAccess", () => {
  it("needs a grant on the source itself", () => {
    const grants = [grant(everyone, { kind: "schema", schema: "public" }, "query")];
    expect(resolveSourceAccess(grants, groups(everyone), source)).toEqual({
      level: "none",
      native: false,
    });
  });

  it("allows native queries only with query on the whole source and the flag", () => {
    expect(
      resolveSourceAccess(
        [grant(analysts, { kind: "source" }, "query", { native: true })],
        groups(analysts),
        source,
      ),
    ).toEqual({ level: "query", native: true });
    expect(
      resolveSourceAccess([grant(analysts, { kind: "source" }, "query")], groups(analysts), source),
    ).toEqual({
      level: "query",
      native: false,
    });
  });

  it("is lowered by the same group's narrower grants and row policies", () => {
    const narrowed = [
      grant(analysts, { kind: "source" }, "query", { native: true }),
      grant(analysts, { kind: "table", tableId: salaries.tableId }, "none"),
    ];
    expect(resolveSourceAccess(narrowed, groups(analysts), source)).toEqual({
      level: "none",
      native: false,
    });

    const withPolicy = [
      grant(analysts, { kind: "source" }, "query", { native: true }),
      grant(analysts, { kind: "table", tableId: orders.tableId }, "query", {
        rowPolicy: policy("region"),
      }),
    ];
    expect(resolveSourceAccess(withPolicy, groups(analysts), source)).toEqual({
      level: "none",
      native: false,
    });

    const viewOnly = [
      grant(analysts, { kind: "source" }, "query", { native: true }),
      grant(analysts, { kind: "schema", schema: "hr" }, "view"),
    ];
    expect(resolveSourceAccess(viewOnly, groups(analysts), source)).toEqual({
      level: "view",
      native: false,
    });
  });

  it("is not lowered by another group's restrictions", () => {
    const grants = [
      grant(analysts, { kind: "source" }, "query", { native: true }),
      grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
        rowPolicy: policy("region"),
      }),
    ];
    expect(resolveSourceAccess(grants, groups(analysts, sales), source)).toEqual({
      level: "query",
      native: true,
    });
    expect(resolveSourceAccess(grants, groups(sales), source)).toEqual({
      level: "none",
      native: false,
    });
  });
});

describe("grantChangesNothing", () => {
  it("is true of a grant without a policy that gives what its wider grant gives", () => {
    const sourceGrant = grant(sales, { kind: "source" }, "view");
    const hr = grant(sales, { kind: "schema", schema: "hr" }, "none");
    const sameAsSource = grant(sales, { kind: "table", tableId: orders.tableId }, "view");
    const sameAsSchema = grant(sales, { kind: "table", tableId: salaries.tableId }, "none");
    const grants = [sourceGrant, hr, sameAsSource, sameAsSchema];
    expect(grantChangesNothing(grants, sameAsSource, orders.schema)).toBe(true);
    expect(grantChangesNothing(grants, sameAsSchema, salaries.schema)).toBe(true);
    expect(grantChangesNothing(grants, hr, null)).toBe(false);
    expect(grantChangesNothing(grants, sourceGrant, null)).toBe(false);
    expect(
      widerLevel(grants, sales, source, hr.scope as { kind: "schema"; schema: string }, null),
    ).toBe("view");
    // Lowering the source leaves it giving what it gave: it is no longer the same.
    const lowered = [grant(sales, { kind: "source" }, "none"), hr, sameAsSource, sameAsSchema];
    expect(grantChangesNothing(lowered, sameAsSource, orders.schema)).toBe(false);
    expect(resolveTableAccess(lowered, groups(sales), source, orders).level).toBe("view");
  });

  it("is false of a grant with a row policy, and of one with no wider grant to equal", () => {
    const limited = grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
      rowPolicy: policy("region"),
    });
    expect(
      grantChangesNothing([grant(sales, { kind: "source" }, "view"), limited], limited, "public"),
    ).toBe(false);
    const alone = grant(sales, { kind: "table", tableId: orders.tableId }, "none");
    expect(grantChangesNothing([alone], alone, "public")).toBe(true);
    const given = grant(sales, { kind: "table", tableId: orders.tableId }, "view");
    expect(grantChangesNothing([given], given, "public")).toBe(false);
  });
});

describe("resolveGroupSourceAccess", () => {
  it("names the narrower grants that take SQL away from a group", () => {
    const lower = grant(analysts, { kind: "table", tableId: orders.tableId }, "view");
    const limited = grant(analysts, { kind: "table", tableId: salaries.tableId }, "query", {
      rowPolicy: policy("region"),
    });
    const same = grant(analysts, { kind: "schema", schema: "public" }, "query");
    const sourceGrant = grant(analysts, { kind: "source" }, "query", { native: true });
    expect(resolveGroupSourceAccess([sourceGrant, same], analysts, source)).toEqual({
      level: "query",
      native: true,
      loweredBy: [],
    });
    expect(resolveGroupSourceAccess([sourceGrant, same, lower], analysts, source)).toEqual({
      level: "view",
      native: false,
      loweredBy: [lower],
    });
    expect(resolveGroupSourceAccess([sourceGrant, limited], analysts, source)).toEqual({
      level: "none",
      native: false,
      loweredBy: [limited],
    });
    expect(resolveGroupSourceAccess([lower], analysts, source)).toEqual({
      level: "none",
      native: false,
      loweredBy: [],
    });
  });
});

describe("explainTableAccess", () => {
  it("names the group that gives the level apart from the one that gives every row", () => {
    // Everyone sees every row; Sales may build, but only on its rows: the person builds on every row.
    const grants = [
      grant(everyone, { kind: "source" }, "view"),
      grant(sales, { kind: "table", tableId: orders.tableId }, "query", {
        rowPolicy: policy("region"),
      }),
    ];
    expect(
      explainTableAccess(new DataGrantIndex(grants), groups(everyone, sales), source, orders),
    ).toEqual({
      level: "query",
      rows: "all",
      levelBy: [sales],
      rowsBy: [everyone],
    });
  });

  it("names every group whose policy limits the rows, and none for a table not given", () => {
    const grants = [
      grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
        rowPolicy: policy("region"),
      }),
      grant(analysts, { kind: "table", tableId: orders.tableId }, "query", {
        rowPolicy: policy("team"),
      }),
    ];
    expect(
      explainTableAccess(
        new DataGrantIndex(grants),
        groups(everyone, sales, analysts),
        source,
        orders,
      ),
    ).toEqual({
      level: "query",
      rows: [policy("region"), policy("team")],
      levelBy: [analysts],
      rowsBy: [sales, analysts],
    });
    expect(
      explainTableAccess(new DataGrantIndex(grants), groups(everyone, sales), source, salaries),
    ).toEqual({
      level: "none",
      rows: [],
      levelBy: [],
      rowsBy: [],
    });
  });

  it("decides as resolveTableAccess does", () => {
    const grants = [
      grant(everyone, { kind: "source" }, "view"),
      grant(everyone, { kind: "schema", schema: "hr" }, "none"),
      grant(analysts, { kind: "table", tableId: salaries.tableId }, "query"),
      grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
        rowPolicy: policy("region"),
      }),
    ];
    for (const people of [groups(everyone), groups(everyone, sales), groups(analysts, sales)]) {
      for (const table of [orders, salaries]) {
        const { level, rows } = explainTableAccess(
          new DataGrantIndex(grants),
          people,
          source,
          table,
        );
        expect({ level, rows }).toEqual(resolveTableAccess(grants, people, source, table));
      }
    }
  });
});

describe("groupsLiftingPolicy", () => {
  it("names the groups that give the table without a policy", () => {
    const restricted = grant(sales, { kind: "table", tableId: orders.tableId }, "view", {
      rowPolicy: policy("region"),
    });
    const grants = [
      restricted,
      grant(everyone, { kind: "source" }, "view"),
      grant(analysts, { kind: "schema", schema: "hr" }, "query"),
    ];
    expect(groupsLiftingPolicy(new DataGrantIndex(grants), restricted, orders)).toEqual([everyone]);
    expect(groupsLiftingPolicy(new DataGrantIndex([restricted]), restricted, orders)).toEqual([]);
  });
});

/**
 * The rules once more, as a plain search of every grant for each question:
 * the most specific of a group's grants that covers a table, and the most
 * permissive of a person's groups.
 */
function searched(
  grants: readonly DataGrant[],
  groupIds: Iterable<string>,
  table: { tableId: string; schema: string | null },
) {
  const deciding = [...groupIds].flatMap((groupId) => {
    const own = grants.filter((each) => each.groupId === groupId && each.datasourceId === source);
    const on = (test: (scope: DataGrant["scope"]) => boolean) =>
      own.find((each) => test(each.scope));
    const grant =
      on((scope) => scope.kind === "table" && scope.tableId === table.tableId) ??
      on((scope) => scope.kind === "schema" && scope.schema === table.schema) ??
      on((scope) => scope.kind === "source");
    return grant && grant.level !== "none" ? [grant] : [];
  });
  const level = (["query", "view"] as const).find((each) =>
    deciding.some((grant) => grant.level === each),
  );
  const policies = deciding.flatMap((grant) => grant.rowPolicy ?? []);
  return {
    level: level ?? "none",
    rows: deciding.length > policies.length ? "all" : policies,
  };
}

describe("grants looked up, not searched", () => {
  const at = (n: number) => ({ tableId: `t${n}`, schema: n % 4 === 3 ? null : `s${n % 4}` });
  const tables = Array.from({ length: 12 }, (_, n) => at(n));
  const people = Array.from({ length: 6 }, (_, n) => `g${n}`);

  /** Grants of six groups on a source, its schemas, and its tables, and on another source like it. */
  function randomGrants(next: (n: number) => number): DataGrant[] {
    const scopes: DataGrant["scope"][] = [
      { kind: "source" },
      ...["s0", "s1", "s2"].map((schema) => ({ kind: "schema" as const, schema })),
      ...tables.map(({ tableId }) => ({ kind: "table" as const, tableId })),
    ];
    // Every other source, and from every other place in it to hardly any.
    const density = 2 ** (1 + next(5));
    const grants: DataGrant[] = [];
    for (const datasourceId of [source, "ds-2"]) {
      for (const groupId of people) {
        for (const scope of scopes) {
          if (next(scope.kind === "source" ? 2 : density) !== 0) continue;
          const level = (["none", "view", "query"] as const)[next(3)] ?? "none";
          const limited = scope.kind === "table" && level !== "none" && next(2) === 0;
          const native = scope.kind === "source" && level === "query" && next(2) === 0;
          grants.push({
            ...{ groupId, datasourceId, scope, level },
            ...(limited ? { rowPolicy: policy(`${groupId}-${scope.tableId}`) } : {}),
            ...(native ? { native } : {}),
          });
        }
      }
    }
    // In no order: which grant decides never hangs on it.
    return grants
      .map((each) => ({ each, by: next(1_000_000) }))
      .sort((a, b) => a.by - b.by)
      .map(({ each }) => each);
  }

  it("answers as a search of every grant does, over many sets of grants", () => {
    const random = mulberry32(3);
    const next = (n: number) => Math.floor(random() * n);
    const answers = { none: 0, all: 0, limited: 0, lifted: 0, native: 0, narrowed: 0 };
    for (let round = 0; round < 400; round += 1) {
      const grants = randomGrants(next);
      const index = new DataGrantIndex(grants);
      const mine = groups(...people.filter(() => next(2) === 0));
      const said = JSON.stringify({ grants, mine: [...mine] });
      for (const table of tables) {
        const expected = searched(grants, mine, table);
        expect(resolveTableAccess(index, mine, source, table), said).toEqual(expected);
        const { levelBy, rowsBy, ...explained } = explainTableAccess(index, mine, source, table);
        expect(explained, said).toEqual(expected);
        const alone = [...mine].map((id) => ({ id, ...searched(grants, [id], table) }));
        const giving = alone.filter((each) => each.level !== "none");
        expect(levelBy, said).toEqual(
          giving.filter((each) => each.level === expected.level).map((each) => each.id),
        );
        expect(rowsBy, said).toEqual(
          giving
            .filter((each) => expected.rows !== "all" || each.rows === "all")
            .map((each) => each.id),
        );
        answers[expected.level === "none" ? "none" : expected.rows === "all" ? "all" : "limited"] +=
          1;
      }
      for (const grant of grants) {
        const { scope, groupId } = grant;
        if (grant.datasourceId !== source || scope.kind === "source") continue;
        const table = tables.find(
          (each) => scope.kind === "table" && each.tableId === scope.tableId,
        );
        const without = grants.filter((each) => each !== grant);
        const place = table ?? {
          tableId: "",
          schema: scope.kind === "schema" ? scope.schema : null,
        };
        expect(widerLevel(index, groupId, source, scope, place.schema), said).toBe(
          searched(without, [groupId], place).level,
        );
        if (!table || !grant.rowPolicy) continue;
        const lifting = people.filter(
          (each) => each !== groupId && searched(grants, [each], table).rows === "all",
        );
        expect(groupsLiftingPolicy(index, grant, table).sort(), said).toEqual(lifting);
        if (lifting.length > 0) answers.lifted += 1;
      }
      for (const groupId of people) {
        // A whole source: its own grant there, lowered by the least any narrower one gives.
        const own = grants.filter(
          (each) => each.groupId === groupId && each.datasourceId === source,
        );
        const whole = own.find((each) => each.scope.kind === "source");
        const least = own.map((each) => (each.rowPolicy ? "none" : each.level));
        const level = !whole
          ? "none"
          : ((["none", "view"] as const).find((each) => least.includes(each)) ?? "query");
        const native = level === "query" && whole?.native === true;
        const given = resolveGroupSourceAccess(index, groupId, source);
        expect({ level: given.level, native: given.native }, said).toEqual({ level, native });
        if (native) answers.native += 1;
        if (given.loweredBy.length > 0) answers.narrowed += 1;
      }
    }
    // Every kind of answer came up, refusals among them, over and over.
    for (const times of Object.values(answers)) expect(times).toBeGreaterThan(20);
  });

  it("goes over the grants once, however many tables are decided and policies explained", () => {
    let looks = 0;
    const count = 2000;
    const limited = policy("region");
    const grants = Array.from({ length: count }, (_, n) => ({
      ...{ groupId: `g${n % 50}`, datasourceId: source, level: "view" as const },
      rowPolicy: limited,
      get scope() {
        looks += 1;
        return { kind: "table" as const, tableId: `t${n}` };
      },
    }));
    const index = new DataGrantIndex(grants);
    const made = looks;
    expect(made).toBeLessThanOrEqual(2 * count);
    for (const [n, grant] of grants.entries()) {
      const table = { tableId: `t${n}`, schema: "public" };
      expect(resolveTableAccess(index, groups(grant.groupId), source, table).rows).toHaveLength(1);
      expect(groupsLiftingPolicy(index, grant, table)).toEqual([]);
    }
    expect(looks).toBe(made);
  });
});

describe("groupsThatCanSee", () => {
  /** Grants of many groups on many collections, the same every run. */
  function grantsOf(count: number, groups: number, collections: number): ContentGrant[] {
    const levels: ContentLevel[] = ["none", "view", "edit"];
    const seen = new Set<string>();
    const grants: ContentGrant[] = [];
    const random = mulberry32(7);
    // The remainder of its 32 bits: which grants seed 7 draws, refusals among them, hangs on it.
    const next = (n: number) => (random() * 2 ** 32) % n;
    while (grants.length < count) {
      const groupId = `g${next(groups)}`;
      const collectionId = `c${next(collections)}`;
      if (seen.has(`${groupId}/${collectionId}`)) continue;
      seen.add(`${groupId}/${collectionId}`);
      grants.push({ groupId, collectionId, level: levels[next(3)] as ContentLevel });
    }
    return grants;
  }

  /** The rule as a plain search: for each group the nearest collection with a grant, and the most of them. */
  function searchedLevel(grants: ContentGrant[], groupIds: string[], path: string[]): ContentLevel {
    const levels = groupIds.map((groupId) => {
      const own = grants.filter((grant) => grant.groupId === groupId);
      const nearest = path.find((id) => own.some((grant) => grant.collectionId === id));
      return own.find((grant) => grant.collectionId === nearest)?.level;
    });
    return (["edit", "view"] as const).find((each) => levels.includes(each)) ?? "none";
  }

  it("answers as a search of every grant does, for one group and for several", () => {
    const grants = grantsOf(300, 12, 40);
    const groupIds = [...new Set(grants.map((grant) => grant.groupId))];
    const index = new ContentGrantIndex(grants);
    const levels = new Set<ContentLevel>();
    for (let at = 0; at < 40; at++) {
      const path = [`c${at}`, `c${(at * 7) % 40}`, `c${(at * 13) % 40}`, "c0"];
      const expected = groupIds.filter(
        (groupId) => searchedLevel(grants, [groupId], path) !== "none",
      );
      expect(groupsThatCanSee(index, path).sort()).toEqual(expected.sort());
      for (let first = 0; first < groupIds.length; first++) {
        const mine = groupIds.slice(first, first + (at % 4));
        const level = resolveContentLevel(index, new Set(mine), path);
        expect(level).toBe(searchedLevel(grants, mine, path));
        levels.add(level);
      }
    }
    expect([...levels].sort()).toEqual(["edit", "none", "view"]);
  });

  it("reads only the grants on the paths it decides, however many there are", () => {
    // 20,000 grants of 200 groups over 10,000 collections; a level of 100 shown, two deep.
    const grants = grantsOf(20_000, 200, 10_000);
    const index = new ContentGrantIndex(grants);
    let onPaths = 0;
    for (let node = 0; node < 100; node++) {
      const path = [`c${node}`, "c9999"];
      onPaths += path.reduce(
        (sum, id) => sum + grants.filter((grant) => grant.collectionId === id).length,
        0,
      );
      groupsThatCanSee(index, path);
    }
    // One read per collection on each path, and one per grant on it: nothing of the rest.
    expect(index.reads).toBe(100 * 2 + onPaths);
    expect(index.reads).toBeLessThan(1000);
  });
});
