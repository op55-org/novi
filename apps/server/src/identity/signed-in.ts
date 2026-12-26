import { type Me, NoviError } from "@novi/core";
import type { Context } from "hono";
import type { AppEnv } from "../http/router.ts";
import type { Services } from "../services.ts";
import { describeMe, type SignedIn } from "./accounts.ts";
import { setSessionCookie } from "./cookies.ts";
import { loadUserSubject } from "./subject.ts";

/** The answer of a route that just signed someone in: its cookie, and who they are. */
export async function signedInMe(
  services: Services,
  c: Context<AppEnv>,
  signedIn: SignedIn,
): Promise<Me> {
  setSessionCookie(c, services, signedIn);
  const subject = await loadUserSubject(services.db, signedIn.userId, signedIn.session.id);
  if (!subject) throw new NoviError("forbidden", "This account is deactivated.");
  return describeMe(services, subject, signedIn.session.expiresAt);
}
