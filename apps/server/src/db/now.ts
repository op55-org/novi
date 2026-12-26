import { type SQL, sql } from "drizzle-orm";

/**
 * The database's clock, which every server shares: what is timed on it
 * (sessions, one-time links, sign-in attempts, sign-in limits, a person's
 * last sign-in and the end of their sessions) is neither lengthened nor
 * shortened by a server whose own clock is wrong. Kept to milliseconds, as
 * JavaScript keeps times, so an instant written reads back as itself.
 * Within a transaction it is the transaction's start.
 */
export const DB_NOW: SQL<Date> = sql<Date>`date_trunc('milliseconds', now())`;

/**
 * The same clock as it runs, also within a transaction, which may have
 * waited for a lock since it began: for an end that nothing may outlast.
 */
export const DB_CLOCK: SQL<Date> = sql<Date>`date_trunc('milliseconds', clock_timestamp())`;

/** `ms` as an interval, for times reckoned on the database's clock. */
export const interval = (ms: number): SQL => sql`${`${ms} milliseconds`}::interval`;
