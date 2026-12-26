import { NoviError } from "@novi/core";
import { isAdministrator, type Subject } from "../identity/subject.ts";

/**
 * Whether a subject may remove a person for good: an administrator
 * themselves (never an agent acting for one), someone other than the
 * person, and only once the person is deactivated. That keeps an
 * administrator who can sign in: the last one cannot be deactivated
 * (`identity/administrators.ts`), and whoever removes someone else is one.
 * Null when they may, or the refusal, which says nothing of the person to
 * someone who may not ask.
 */
export function decideRemoval(
  subject: Subject,
  person: { id: string; name: string; active: boolean },
): NoviError | null {
  if (subject.type !== "user" || !isAdministrator(subject)) {
    return new NoviError("forbidden", "Only an administrator can remove someone for good.");
  }
  if (subject.userId === person.id) {
    return new NoviError(
      "forbidden",
      "You cannot remove yourself. Ask another administrator to do it.",
    );
  }
  if (person.active) {
    return new NoviError(
      "conflict",
      `${person.name} can still sign in. Deactivate them before removing them for good.`,
    );
  }
  return null;
}
