import { beforeAll, describe, it as dialectTest, expect } from "vitest";
import { render } from "../src/index.ts";
import {
  BUDGETED,
  compiled,
  costOf,
  createTables,
  decided,
  movedName,
  movesOf,
} from "./cost-questions.ts";
import { forEachDialect, forEachEngine } from "./engines.ts";
import { planShape } from "./plans.ts";

/**
 * What the rules about values ordinary tables do not hold add to the
 * questions ordinary tables are asked (`cost-questions.ts`), as far as it
 * is the same on every run: the shape of each question's plan, read from
 * the engine's own plan (`plans.ts`): each table read once, the aggregate
 * states a person's statement keeps, and no check for such values computed
 * for each row (they run after aggregation, once for each group); the
 * statement's text within `TEXT_BUDGET` times the plain statement's; where
 * a question filters on a time, that a range of the stored column chooses
 * what the engine reads (`narrows`); and the statement of a wall-clock time
 * moved in a zone growing by a step for each move.
 *
 * What they take is measured, and held to nothing, by
 * `node scripts/measure-statements.mjs`.
 */

/**
 * Enough rows that a planner reads an index for a range rather than the
 * table, and no more than PostgreSQL's ANALYZE reads whole (300 for each of
 * its 100 statistics targets): of more it takes a sample, and a plan may turn
 * on which rows those are. The values that are not finite come on top of `kept`.
 */
const SIZES = { facts: 20_000, kept: 29_000 };
/** The most a compiled statement's text may be, as a multiple of the plain one's. */
const TEXT_BUDGET = 30;

forEachDialect((descriptor) => {
  describe("the cost test's differences", () => {
    dialectTest("name only budgeted questions and the engine's instances, each with why", () => {
      const questions = new Set(BUDGETED.map((question) => question.name));
      const instances = new Set(descriptor.instances.map((instance) => instance.name));
      for (const [name, cost] of Object.entries(descriptor.differences.costs ?? {})) {
        const aims = typeof cost.aim === "object" ? Object.keys(cost.aim) : [];
        expect({
          name,
          asked: questions.has(name),
          why: cost.why !== "",
          instances: aims.filter((each) => !instances.has(each)),
        }).toEqual({ name, asked: true, why: true, instances: [] });
      }
    });
  });
});

forEachEngine(({ engines, descriptor, it }) => {
  beforeAll(async () => {
    for (const engine of engines) await createTables(engine, SIZES);
  });

  describe("what the rules about values ordinary tables do not hold cost", () => {
    for (const question of BUDGETED) {
      it(`keeps the plan of ${question.name} the plain statement's, and its text in budget`, async () => {
        for (const engine of engines) {
          const cost = costOf(engine, question);
          const result = compiled(engine, question);
          if (!result.ok || cost?.refused !== undefined) {
            // Refused past a size, as its descriptor says.
            const refused = result.ok ? "" : result.diagnostics.map((d) => d.message).join(" ");
            expect(refused).toMatch(cost?.refused ?? /^$/);
            continue;
          }
          const { request } = result;
          // Another engine's planner takes seconds over a moved time written for this one.
          const planned = engine.standIn === undefined || question.slow !== true;
          const shape = planned ? await planShape(engine, request) : undefined;
          if (shape !== undefined) {
            const { narrows } = question;
            const narrowed =
              narrows === undefined ||
              cost?.unnarrowed !== undefined ||
              narrows.unless(descriptor) !== undefined ||
              shape.narrowed?.includes(narrows.column) !== false;
            const states = cost?.states ?? decided(question.states, descriptor);
            expect
              .soft({
                scans: shape.scans,
                states: shape.states ?? states,
                perRow:
                  cost?.perRow === undefined ? (shape.perRow ?? []) : (shape.perRow?.length ?? 0),
                narrowed,
              })
              .toEqual({
                scans: cost?.tables ?? decided(question.tables ?? 1, descriptor),
                states,
                perRow: cost?.perRow ?? [],
                narrowed: true,
              });
          }
          const plain = render(question.plain(engine), engine.dialect).text;
          expect(request.text.length / plain.length).toBeLessThanOrEqual(cost?.text ?? TEXT_BUDGET);
          // The statement runs: a plan is not an answer.
          if (planned) await engine.raw(request.text, request.params, request.kinds);
        }
      });
    }

    it("grows the statement of a wall-clock time moved in a zone by a step for each move", () => {
      for (const engine of engines) {
        // Refused past a size, as the question of five moves holds.
        if (costOf(engine, { name: movedName(5) })?.refused !== undefined) continue;
        const [one, three, five] = [1, 3, 5].map((steps) => {
          const result = compiled(engine, movesOf("lt", steps));
          return result.ok ? result.request.text.length : Number.POSITIVE_INFINITY;
        }) as [number, number, number];
        // A day and an hour more each time: the second pair adds no more than the first.
        expect(five - three, `${one}, ${three}, ${five}`).toBeLessThanOrEqual((three - one) * 1.1);
      }
    });
  });
});
