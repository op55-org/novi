/**
 * Fills an installation's application database with people and questions,
 * for `scripts/measure.mjs`: 2,000 people and 5,000 questions through the
 * API would take minutes. The server must be stopped, and this started
 * with its environment.
 *
 *   node scripts/seed-installation.ts <plan.json>
 *
 * Each person is in three groups and has a personal collection, as one
 * invited has. Each question is a copy of one the API saved (its query,
 * chart, columns, and what it reads) under a name and in a collection of
 * its own, with its first revision.
 */
import { readFileSync } from "node:fs";
import { nameSortKey, newId } from "@novi/core";
import { inArray } from "drizzle-orm";
import { loadConfig } from "../src/config.ts";
import { memberships, questions, revisions, users } from "../src/db/schema.ts";
import { insertUser } from "../src/identity/accounts.ts";
import { systemClock } from "../src/platform/clock.ts";
import { createLogger } from "../src/platform/logger.ts";
import { openRuntime } from "../src/runtime.ts";

interface Plan {
  people: number;
  groups: string[];
  countries: string[];
  questionCount: number;
  /** The questions copied, in turn. */
  questions: string[];
  collections: string[];
  largest: string;
  /** How many of the copies go to `largest`; the rest are shared among the others. */
  inLargest: number;
}

const FIRST = ["Lena", "Marko", "Ivo", "Petra", "Nina", "Luka", "Sara", "Jonas", "Elif", "Tomas"];
const LAST = ["Horvat", "Novak", "Larsen", "Rossi", "Weber", "Dubois", "Silva", "Kowalski"];
const ABOUT = ["sales", "support", "finance", "the board", "the warehouse", "marketing"];
const BATCH = 500;

const planPath = process.argv[2];
if (planPath === undefined) throw new Error("Give the plan's path.");
const plan = JSON.parse(readFileSync(planPath, "utf8")) as Plan;
const at = <T>(values: readonly T[], index: number): T => values[index % values.length] as T;

const runtime = await openRuntime(loadConfig(process.env), createLogger({ level: "warn" }));
const { db } = runtime.database;
try {
  await db.transaction(async (tx) => {
    for (let n = 0; n < plan.people; n++) {
      const name = `${at(FIRST, n)} ${at(LAST, Math.floor(n / FIRST.length))} ${n + 1}`;
      const { userId } = await insertUser({ clock: systemClock }, tx, {
        email: `person-${n + 1}@example.com`,
        name,
        passwordHash: null,
        attributes: { country: at(plan.countries, n), account: n + 1 },
        grantedBy: null,
      });
      const joined = new Set([n, n * 7 + 3, n * 13 + 5].map((turn) => at(plan.groups, turn)));
      await tx.insert(memberships).values(
        [...joined].map((groupId) => ({
          groupId,
          userId,
          origin: "manual",
          grantedBy: null,
          createdAt: new Date(),
        })),
      );
    }
  });

  const copied = await db.select().from(questions).where(inArray(questions.id, plan.questions));
  const snapshots = await db
    .select()
    .from(revisions)
    .where(inArray(revisions.entityId, plan.questions));
  const others = plan.collections.filter((id) => id !== plan.largest);
  const [maker] = await db.select({ id: users.id }).from(users).limit(1);
  for (let from = 0; from < plan.questionCount; from += BATCH) {
    const made = Array.from({ length: Math.min(BATCH, plan.questionCount - from) }, (_, index) => {
      const n = from + index;
      const source = at(copied, n);
      const now = new Date(Date.now() - (plan.questionCount - n) * 60_000);
      const base = source.name.replace(/,.*$/, "");
      const name = `${base} for ${at(ABOUT, Math.floor(n / copied.length))} ${n + 1}`;
      return {
        source,
        row: {
          ...source,
          id: newId(now.getTime()),
          name,
          sortKey: nameSortKey(name),
          collectionId: n < plan.inLargest ? plan.largest : at(others, n),
          revision: 1,
          createdBy: maker?.id ?? null,
          updatedBy: maker?.id ?? null,
          createdAt: now,
          updatedAt: now,
        },
      };
    });
    await db.insert(questions).values(made.map((each) => each.row));
    await db.insert(revisions).values(
      made.flatMap(({ source, row }) => {
        const snapshot = snapshots.find((each) => each.entityId === source.id);
        if (snapshot === undefined) return [];
        const saved = snapshot.snapshot as Record<string, unknown>;
        return [
          {
            ...snapshot,
            id: newId(),
            entityId: row.id,
            revision: 1,
            snapshot: { ...saved, name: row.name, collectionId: row.collectionId } as never,
            createdAt: row.createdAt,
          },
        ];
      }),
    );
  }
} finally {
  await runtime.close();
}
