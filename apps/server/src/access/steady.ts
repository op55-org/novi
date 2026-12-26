import { NoviError } from "@novi/core";
import { forgetScope } from "../pipeline/scope.ts";
import type { AccessChecker } from "./checker.ts";

/**
 * Reading on access that stands still. Nothing is let out on access read
 * before the thing itself: a grant taken away in between would still show
 * something made after it was gone, an answer true at no moment. A read
 * that reads the thing first and then decides (`readQuestions`) keeps to
 * that by its order. A list cannot, since its statement is made of what
 * the person may see, and nor can a dashboard, whose cards are read once
 * it may be opened. So these end with one statement that asks whether
 * everything they decided on is as it was (`AccessChecker.stands`). When
 * it is not, the read is made once more on access as it is now, and
 * refused if that moved too.
 *
 * What a read refuses needs no such question. A change decides inside its
 * own transaction, under the locks that keep access still. A run decides
 * when it starts, and a report asks again before it is sent
 * (`report.ts`), so neither comes here, nor does a published copy, which
 * is read under its maker's ceiling.
 */
export async function onSteadyAccess<T>(
  checker: AccessChecker,
  read: () => Promise<T>,
): Promise<T> {
  if (checker.report || checker.link) return read();
  for (let again = false; ; again = true) {
    const answer = await read();
    if (await checker.stands()) return answer;
    if (again) {
      throw new NoviError(
        "unavailable",
        "Access to this kept changing while it was read. Try again in a moment.",
      );
    }
    await checker.startAgain();
    forgetScope(checker);
  }
}
