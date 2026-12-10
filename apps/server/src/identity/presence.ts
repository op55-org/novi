import { NoviError, RECENT_SIGN_IN_MS, SIGN_IN_AGAIN } from "@novi/core";
import { eq } from "drizzle-orm";
import { users } from "../db/schema.ts";
import { readSignInRequired } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { PASSWORD_CHECK_PER_ACCOUNT, takeAttempt } from "./rate-limit.ts";
import { sessionBeganWithin } from "./sessions.ts";
import type { UserSubject } from "./subject.ts";

/**
 * Refuses unless whoever asks, in a session of `subject`, shows they are
 * the person and not someone holding a session they took: their password
 * again when they may sign in with one, otherwise a sign-in within
 * `RECENT_SIGN_IN_MS`. For what outlasts the session it is asked in
 * (making a token). `doing` finishes "Sign in again to …".
 *
 * A wrong password is counted against `PASSWORD_CHECK_PER_ACCOUNT`, with
 * changing a password, so neither lets a taken session guess at it.
 */
export async function confirmPerson(
  services: Pick<Services, "db" | "clock" | "passwords">,
  subject: UserSubject,
  password: string | undefined,
  doing: string,
): Promise<void> {
  const [user] = await services.db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, subject.userId));
  const hash = user?.passwordHash ?? null;
  if (hash !== null && !(await readSignInRequired(services.db))) {
    if (password === undefined) {
      throw new NoviError("invalid-request", "Enter your password.", {
        details: { issues: [{ path: "body.password", message: "Enter your password." }] },
      });
    }
    // Counted before the slow check, as sign-in is; the right password gives it back.
    const attempt = await takeAttempt(services, PASSWORD_CHECK_PER_ACCOUNT, subject.userId);
    const check = await services.passwords.verify(password, hash);
    if (!check.ok) {
      throw new NoviError("forbidden", "That password is not right.", {
        details: { field: "password" },
      });
    }
    await attempt.giveBack();
    return;
  }
  const recent =
    subject.sessionId !== null &&
    (await sessionBeganWithin(services, services.db, subject.sessionId, RECENT_SIGN_IN_MS));
  if (!recent) {
    throw new NoviError(
      "forbidden",
      `Sign in again to ${doing}: it needs a sign-in in the last ten minutes, to know it is you.`,
      { details: { reason: SIGN_IN_AGAIN } },
    );
  }
}
