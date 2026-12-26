import { NoviError, type TrialAnswer } from "@novi/core";
import type { Context } from "hono";
import type { AppEnv } from "../http/router.ts";
import type { Actor, Services } from "../services.ts";
import { tryArrival } from "./arrival.ts";
import { tryCredentials } from "./credentials.ts";
import { findProvider } from "./sign-in-providers.ts";
import { changedSinceRead } from "./through.ts";

/**
 * Tries a saved provider that sends the browser nowhere, on or off: with
 * the name and password typed, or with what the administrator's own
 * request carries. `revision` is the provider's as their page shows it:
 * the password goes only where they saw it would. (One that redirects is
 * tried by going there and back: `beginTrial`, `completeTrial`.)
 */
export async function tryHere(
  services: Services,
  actor: Actor,
  providerId: string,
  tried: { revision: number; name?: string | undefined; password?: string | undefined },
  c: Context<AppEnv>,
): Promise<TrialAnswer> {
  const row = await findProvider(services.db, providerId);
  if (!row) throw new NoviError("not-found", "There is no such sign-in provider.");
  if (row.revision !== tried.revision) throw changedSinceRead(row.name);
  const kind = services.signIn.kind(row.type);
  if (kind?.shape === "credentials") {
    const { name = "", password = "" } = tried;
    if (name.trim() === "") {
      throw new NoviError("invalid-request", `${kind.nameLabel} is needed.`, {
        details: { field: "name" },
      });
    }
    return tryCredentials(
      services,
      actor,
      row,
      kind,
      { name: name.trim(), password },
      c.get("request"),
    );
  }
  if (kind?.shape === "per-request") return tryArrival(services, actor, row, kind, c);
  throw new NoviError("unsupported", "This provider is tried by signing in at it.");
}
