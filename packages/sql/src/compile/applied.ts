import {
  type Chunk,
  join,
  type RenderTarget,
  raw,
  render,
  type Sql,
  sql,
  withParts,
} from "../sql.ts";

/**
 * Values a select computes once beside its input (`once` of `sql.ts`), for
 * an engine that takes `CROSS APPLY` (`Dialect.applies`): each becomes a
 * column of a `CROSS APPLY (SELECT …)` after the select's joins, and is
 * read by its name wherever the select repeats it. A value made of others
 * is computed in an apply after theirs.
 */

/** Writes a value as a text that is the same for the same value, whichever fragments it is made of. */
const KEY: RenderTarget = {
  quoteIdentifier: (name) => JSON.stringify(name),
  bind: (_index, value, type) => ({ text: `<${type} ${JSON.stringify(value)}>`, value }),
};

/** A select's columns, each by its name. */
const named = (columns: readonly { name: Sql; value: Sql }[]): Sql =>
  join(
    columns.map(({ name, value }) => sql`${value} AS ${name}`),
    ", ",
  );

/** A fragment with its values read by name, and the last apply it reads (-1 for none). */
interface Lifted {
  sql: Sql;
  level: number;
}

export class AppliedValues {
  private readonly applies: { alias: string; columns: { name: Sql; value: Sql }[] }[] = [];
  private readonly named = new Map<string, Lifted>();
  private readonly lifted = new WeakMap<Sql, Lifted>();
  /** The first apply a new value may be computed in: those before are written already. */
  private from = 0;
  private readonly alias: () => string;
  private readonly column: (index: number) => string;
  private readonly onNamed: (reference: Sql, value: Sql) => void;
  private readonly held: ((value: Sql) => Sql) | undefined;

  /**
   * `alias` gives a fresh name for an apply, `column` the name of its
   * columns by place; `onNamed` is told of each value and what it is read by.
   * `held` keeps the planner from copying a value into each place that
   * reads its name (`Dialect.heldValue`).
   */
  constructor(
    alias: () => string,
    column: (index: number) => string,
    onNamed: (reference: Sql, value: Sql) => void,
    held?: ((value: Sql) => Sql) | undefined,
  ) {
    this.alias = alias;
    this.column = column;
    this.onNamed = onNamed;
    this.held = held;
  }

  /** `fragment` with each value to compute once read by its name. */
  lift(fragment: Sql): Sql {
    return this.walk(fragment).sql;
  }

  /**
   * The applies the values lifted since the last call are computed in, to
   * write after the select's joins and the applies given before. Values
   * lifted after it may read what is written after these.
   */
  take(): Sql[] {
    const taken = this.applies.slice(this.from);
    this.from = this.applies.length;
    return taken.map(({ alias, columns }) => {
      const { held } = this;
      let select = sql`SELECT ${named(columns)}`;
      if (held !== undefined) {
        const row = raw(this.alias());
        const kept = columns.map(({ name }) => ({ name, value: held(sql`${row}.${name}`) }));
        select = sql`SELECT ${named(kept)} FROM (${select}) AS ${row}`;
      }
      return sql`CROSS APPLY (${select}) AS ${raw(alias)}`;
    });
  }

  private walk(fragment: Sql): Lifted {
    const known = this.lifted.get(fragment);
    if (known !== undefined) return known;
    let level = -1;
    let changed = false;
    const parts = fragment.parts.map((part): Chunk | Sql => {
      let next: Lifted;
      if (!("kind" in part)) next = this.walk(part);
      else if (part.kind === "once") next = this.name(part.of);
      else return part;
      level = Math.max(level, next.level);
      if (next.sql !== part) changed = true;
      return next.sql;
    });
    const result = { sql: changed ? withParts(parts) : fragment, level };
    this.lifted.set(fragment, result);
    return result;
  }

  private name(value: Sql): Lifted {
    const inner = this.walk(value);
    const key = render(inner.sql, KEY).text;
    const known = this.named.get(key);
    if (known !== undefined) return known;
    const level = Math.max(inner.level + 1, this.from);
    let apply = this.applies[level];
    if (apply === undefined) {
      apply = { alias: this.alias(), columns: [] };
      this.applies[level] = apply;
    }
    const column = raw(this.column(apply.columns.length));
    apply.columns.push({ name: column, value: inner.sql });
    const reference = sql`${raw(apply.alias)}.${column}`;
    this.onNamed(reference, inner.sql);
    const named = { sql: reference, level };
    this.named.set(key, named);
    return named;
  }
}
