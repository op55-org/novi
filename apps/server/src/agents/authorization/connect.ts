import {
  type AgentSettings,
  agentScopeSchema,
  type ConnectQuestion,
  connectRoutes,
  idSchema,
  isNoviError,
  NoviError,
  newId,
  type RouteRequest,
  type TokenPolicy,
} from "@novi/core";
import { z } from "zod";
import { accessFor } from "../../access/checker.ts";
import { transaction } from "../../db/transactions.ts";
import type { Router } from "../../http/router.ts";
import {
  heldChoices,
  holdLimit,
  noRoomForToken,
  roomForToken,
  takeTokenMade,
} from "../../identity/access-tokens.ts";
import { connectionOf, endReplaced } from "../../identity/app-tokens.ts";
import { confirmPerson } from "../../identity/presence.ts";
import { holdPerson, type UserSubject } from "../../identity/subject.ts";
import type { Actor, RequestInfo, Services } from "../../services.ts";
import { authorizationIssuer, signingInPossible } from "../addresses.ts";
import { describeToken, namesOf } from "../described.ts";
import { readAgentSettings } from "../settings.ts";
import { keepApp, rowIdOf } from "./apps.ts";
import { makeCode } from "./codes.ts";
import { countRefusal } from "./limits.ts";
import { type AskedToConnect, decodedQuery, readRequest, sendTo, withAnswer } from "./requests.ts";

/**
 * The question an app's request puts to a person, and their answer. The
 * question is answered with a ticket: the request itself and what the page
 * showed of it, sealed, for this person, in this session, for half an hour.
 * The answer reads the request again, whole: the app may have been removed,
 * its way in turned off, its document changed, or what apps may be given
 * here widened or narrowed while the person looked at the page, and what
 * they allow is what they were shown or nothing.
 *
 * A person has one connection with an app. Where they have one, the question
 * shows it, and Allow puts what they allow in its place: in the transaction
 * that keeps it, the connection they had ends, its access and refresh tokens
 * with it, and so does any code of an earlier answer that was not traded yet
 * (`endReplaced`). From then on the app has nothing until it trades the new
 * code. A page that did not show the connection there is, is out of date.
 */

/** How long a question may be looked at before it is answered. */
export const TICKET_MS = 30 * 60_000;

/** A ticket's contents. */
const ticketSchema = z.strictObject({
  version: z.literal(1),
  /** The question: allowed once. */
  id: idSchema,
  userId: idSchema,
  sessionId: idSchema,
  query: z.string(),
  /** What the page showed. */
  name: z.string(),
  redirectUri: z.string(),
  scopes: z.array(agentScopeSchema),
  /** The connection the page said an answer ends; null where it said there is none. */
  connected: idSchema.nullable(),
  until: z.number(),
});
type Ticket = z.infer<typeof ticketSchema>;

const sealedFor = (userId: string) => ({ entity: "agent-connect", id: userId, field: "ticket" });

/** The question's page is out of date: what it showed is no longer what an answer would do. */
const outOfDate = () =>
  new NoviError(
    "conflict",
    "This page is out of date: what the app asks for or has already changed since, or the page was open too long. Reload it, or start again from the app.",
  );

function openTicket(services: Services, subject: UserSubject, sealed: string): Ticket {
  let ticket: z.ZodSafeParseResult<Ticket>;
  try {
    ticket = ticketSchema.safeParse(
      JSON.parse(services.secrets.open(sealed, sealedFor(subject.userId))),
    );
  } catch {
    // Made up, changed, or another person's: none is said to be which.
    throw outOfDate();
  }
  if (
    !ticket.success ||
    ticket.data.userId !== subject.userId ||
    ticket.data.sessionId !== subject.sessionId ||
    ticket.data.until <= services.clock.now().getTime()
  ) {
    throw outOfDate();
  }
  return ticket.data;
}

/** The settings, or the refusal of a page that does not exist while agents, or signing in, are off. */
async function settingsOn(services: Services): Promise<AgentSettings> {
  const settings = await readAgentSettings(services.db);
  if (!settings.enabled || !signingInPossible(services.config.site)) {
    throw new NoviError("not-found", "There is no such page.");
  }
  return settings;
}

/**
 * Runs `work`, counting what it refuses against the address it came from,
 * as the protocol's paths do. What a limit refused, that limit counted; and
 * what cannot be done now is no refusal.
 */
async function countingRefusals<T>(
  services: Services,
  request: RequestInfo,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isNoviError(error) && error.status < 500 && error.code !== "rate-limited") {
      await countRefusal(services, request);
    }
    throw error;
  }
}

export function registerConnect(router: Router, services: Services): void {
  router.route(connectRoutes.read, async ({ subject, body, request }) => {
    const settings = await settingsOn(services);
    return countingRefusals(services, request, () =>
      question(services, settings, subject, body.request, request),
    );
  });

  router.route(connectRoutes.answer, async ({ actor, body, request }) => {
    const settings = await settingsOn(services);
    return countingRefusals(services, request, () =>
      answer(services, settings, actor, body, request),
    );
  });
}

/** What an app's request asks of the person who opened it, with the ticket their answer names. */
async function question(
  services: Services,
  settings: AgentSettings,
  subject: UserSubject,
  encoded: string,
  request: RequestInfo,
): Promise<ConnectQuestion> {
  const query = decodedQuery(encoded);
  const found = await readRequest(services, settings, subject, query, request);
  if ("refused" in found) {
    // Answered, so the page can offer the way back to the app; refused all the same.
    await countRefusal(services, request);
    const { app, redirectUri, message, location } = found.refused;
    return { state: "refused", app: app.name, message, sendTo: sendTo(redirectUri), location };
  }
  const { app, redirectUri, scopes } = found.asked;
  const at = services.clock.now();
  const now = at.getTime();
  const clientId = await rowIdOf(services.db, app);
  const held =
    clientId === null ? null : await connectionOf(services.db, subject.userId, clientId, at);
  const ticket: Ticket = {
    version: 1,
    id: newId(now),
    userId: subject.userId,
    sessionId: subject.sessionId ?? "",
    query,
    name: app.name,
    redirectUri,
    scopes,
    connected: held?.id ?? null,
    until: now + TICKET_MS,
  };
  return {
    state: "ask",
    ticket: services.secrets.seal(JSON.stringify(ticket), sealedFor(subject.userId)),
    app: { name: app.name, kind: app.kind, address: app.address },
    sendTo: sendTo(redirectUri),
    scopes,
    connected:
      held === null
        ? null
        : describeToken(held, await namesOf(services, [held], accessFor(services, subject))),
    policy: policyOf(services, settings),
  };
}

/** Where the person's answer sends them: the app's address, with a code, or that they declined. */
async function answer(
  services: Services,
  settings: AgentSettings,
  actor: Actor & { subject: UserSubject },
  body: RouteRequest<typeof connectRoutes.answer>["body"],
  request: RequestInfo,
): Promise<{ location: string }> {
  const { subject } = actor;
  const ticket = openTicket(services, subject, body.ticket);
  const found = await readRequest(services, settings, subject, ticket.query, request);
  if (
    "refused" in found ||
    found.asked.app.name !== ticket.name ||
    found.asked.redirectUri !== ticket.redirectUri ||
    // In their one order, both. More to choose from is another question as much as less is.
    found.asked.scopes.join(" ") !== ticket.scopes.join(" ")
  ) {
    throw outOfDate();
  }
  const { asked } = found;
  const answered: Record<string, string> =
    body.allow === null
      ? { error: "access_denied", error_description: "The person declined." }
      : { code: await allow(services, actor, settings, ticket, asked, body.allow) };
  return {
    location: withAnswer(asked.redirectUri, {
      ...answered,
      state: asked.state,
      iss: authorizationIssuer(services.config.site),
    }),
  };
}

/** What a page that offers a token's choices needs of the administrator's. */
export function policyOf(services: Pick<Services, "config">, settings: AgentSettings): TokenPolicy {
  return {
    enabled: settings.enabled,
    results: settings.results,
    tokenDefaultDays: settings.tokenDefaultDays,
    tokenMaxDays: settings.tokenMaxDays,
    signingIn: signingInPossible(services.config.site),
  };
}

/**
 * Keeps what the person allowed, once they showed it is them, in place of
 * what the app has of them, and returns the code for the app.
 */
async function allow(
  services: Services,
  actor: Actor & { subject: UserSubject },
  settings: AgentSettings,
  ticket: Ticket,
  asked: AskedToConnect,
  choices: NonNullable<RouteRequest<typeof connectRoutes.answer>["body"]["allow"]>,
): Promise<string> {
  const { userId } = actor.subject;
  const chosen = heldChoices(settings, choices, "body.allow");
  if (chosen.scopes.some((scope) => scope !== "content:read" && !asked.scopes.includes(scope))) {
    throw new NoviError(
      "invalid-request",
      "The app did not ask for something you chose, or it cannot be given here. Reload the page and choose again.",
      { details: { issues: [{ path: "body.allow.scopes", message: "Not offered." }] } },
    );
  }
  await confirmPerson(services, actor.subject, choices.password, "connect an app");
  // What may be made in a day is counted here, where the person is told: each code makes one token.
  const made = await takeTokenMade(services, userId);
  try {
    return await transaction(services.db, async (tx) => {
      const now = services.clock.now();
      await holdLimit(tx, actor.subject, chosen.collectionIds, "body.allow");
      // The person before the rest, so of two answers at once the second finds what the first left.
      await holdPerson(tx, userId);
      const clientId = await keepApp(services, tx, asked.app);
      const held = await connectionOf(tx, userId, clientId, now);
      if (held !== null && held.id !== ticket.connected) throw outOfDate();
      await endReplaced(services, tx, actor, clientId);
      if (!(await roomForToken(tx, userId, now))) throw noRoomForToken();
      const code = await makeCode(tx, newId(now.getTime()), {
        ...chosen,
        questionId: ticket.id,
        clientId,
        userId,
        name: asked.app.name,
        redirectUri: asked.redirectUri,
        challenge: asked.challenge,
        resource: asked.resource,
        refreshes: asked.app.refreshes,
      });
      if (code === null) {
        throw new NoviError(
          "conflict",
          "You have answered this already. Start again from the app if it did not connect.",
        );
      }
      return code;
    });
  } catch (error) {
    await made.giveBack();
    throw error;
  }
}
