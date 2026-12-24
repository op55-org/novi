import { integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { questions, users } from "../src/db/schema.ts";
import { askedAbout, DECIDE, STORED_IDS, undecided } from "./support/stored-ids.ts";

/**
 * Whoever adds a table or a column says what deleting content for good and
 * removing a person do to it. That what is said is done is tested in
 * `deletion.test.ts` and `removal.test.ts`.
 */

describe("the account of what the database holds of a person and of content", () => {
  it("has decided about every column that can hold something of either", () => {
    expect(undecided(), DECIDE).toEqual([]);
  });

  it("says nothing of columns that are gone, or that their keys see to", () => {
    const asked = askedAbout();
    expect(
      Object.keys(STORED_IDS).filter((place) => !asked.has(place)),
      "take these out of test/support/stored-ids.ts",
    ).toEqual([]);
  });
});

describe("a table another change adds", () => {
  const id = () => uuid("id").primaryKey();

  it("is asked about where the database does not see to it by itself", () => {
    const grants = pgTable("grants", {
      id: id(),
      userId: uuid("user_id")
        .notNull()
        .references(() => users.id, { onDelete: "cascade" }),
      questionId: uuid("question_id").references(() => questions.id, { onDelete: "set null" }),
      approvedBy: uuid("approved_by").references(() => users.id),
      madeBy: uuid("made_by")
        .notNull()
        .references(() => users.id, { onDelete: "set null" }),
      collectionIds: uuid("collection_ids").array(),
      choices: jsonb("choices"),
      sentTo: text("sent_to"),
      kind: text("kind", { enum: ["app", "person"] }),
      uses: integer("uses"),
      madeAt: timestamp("made_at", { withTimezone: true }),
    });
    expect([...askedAbout([grants]).keys()]).toEqual([
      "grants.approved_by",
      // A key cannot let go of what its column must hold.
      "grants.made_by",
      "grants.collection_ids",
      "grants.choices",
      "grants.sent_to",
    ]);
  });

  it("fails by name, with why it is asked about", () => {
    const answers = pgTable("answers", {
      id: id(),
      answer: text("answer").notNull(),
      askedBy: uuid("asked_by").references(() => users.id),
      about: uuid("about"),
    });
    expect(undecided([answers])).toEqual([
      "answers.answer: text, which can be an id, or say who someone is",
      expect.stringMatching(
        /^answers\.asked_by: its foreign key refuses to let go of a row of users/,
      ),
      "answers.about: uuid, which can hold an id no foreign key looks after",
    ]);
  });
});
