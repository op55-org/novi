import { afterAll } from "vitest";
import { type Answer, Pictures } from "../../src/subscriptions/pictures.ts";
import { PATIENT_DRAWING } from "./server.ts";

/**
 * Imported by a test file whose sendings are not about how a picture is
 * drawn: all of them are drawn by one thread, kept for the file. A server
 * starts one for each sending (`src/subscriptions/worker.ts`), and loading
 * the charts there takes most of a second of a test that sends one report.
 * A sending with a thread of its own is seen in `subscriptions.test.ts`,
 * and the thread itself in `report-pictures.test.ts`.
 */

const { answer } = Pictures.prototype;
const kept = new Pictures(new AbortController().signal, { limits: PATIENT_DRAWING });

// One after another, as a sending asks: two servers of a test may be sending at once.
let before: Promise<unknown> = Promise.resolve();
Pictures.prototype.answer = (input) => {
  const drawn: Promise<Answer> = before.then(() => answer.call(kept, input));
  before = drawn.catch(() => {});
  return drawn;
};

afterAll(async () => {
  Pictures.prototype.answer = answer;
  await kept.close();
});
