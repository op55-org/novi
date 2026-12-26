import type { Database } from "../../src/db/database.ts";

/**
 * Staging a change in the middle of a read, on either database: what
 * someone else commits between two of its statements.
 */
export interface Between {
  /** How many of the changes were made. */
  made(): number;
  /** Stages nothing more. */
  stop(): void;
}

/**
 * After the next statement outside a transaction whose text matches is
 * answered, and before whoever asked has the answer, makes the first of
 * `changes`; after the one following that, the next. Statements of the
 * changes themselves are not counted.
 */
export function betweenStatements(
  db: Database,
  statement: RegExp,
  changes: readonly (() => Promise<unknown>)[],
): Between {
  const { session } = db._;
  const prepare = session.prepareQuery.bind(session);
  let made = 0;
  let changing = false;
  session.prepareQuery = ((query, ...rest) => {
    const prepared = prepare(query, ...rest);
    if (!statement.test(query.sql)) return prepared;
    const execute = prepared.execute.bind(prepared);
    const staged = async (values?: Record<string, unknown>) => {
      const answer = await execute(values);
      const change = changes[made];
      if (!changing && change) {
        changing = true;
        try {
          await change();
          made += 1;
        } finally {
          changing = false;
        }
      }
      return answer;
    };
    prepared.execute = staged as typeof prepared.execute;
    return prepared;
  }) as typeof session.prepareQuery;
  return {
    made: () => made,
    stop: () => {
      session.prepareQuery = prepare as typeof session.prepareQuery;
    },
  };
}
