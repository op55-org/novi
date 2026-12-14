import {
  keepsServiceWords,
  type ListChoices,
  type SyncedContext,
  secretsOf,
  withoutSecrets,
} from "@novi/connectors";
import {
  canListChoices,
  type datasourceRoutes,
  FORM_CHOICE_LENGTH,
  FORM_CHOICE_LIMIT,
  type FormChoices,
  type FormList,
  type FormSpec,
  type FormValue,
  formChoicesSchema,
  isNoviError,
  NoviError,
  offeredFormList,
  type RouteRequest,
  secretKeys,
} from "@novi/core";
import { accessFor } from "../access/checker.ts";
import { createOutbound } from "../identity/outbound.ts";
import { takeAttempt } from "../identity/rate-limit.ts";
import { configOf, findProvider } from "../identity/sign-in-providers.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { engineOf } from "./connections.ts";
import { connectionForm } from "./datasources.ts";
import { checkFormValue } from "./forms.ts";

const TIMEOUT_MS = 10_000;
const ANSWER_BYTES = 256 * 1024;
type Input = RouteRequest<typeof datasourceRoutes.choices>["body"];
type Request = Parameters<ListChoices<unknown>>[2];

/** Shared across servers. Searching must never spend the last try at testing a connection. */
export async function countFormRequest(
  services: Services,
  subject: UserSubject,
  action: "test" | "choices",
): Promise<void> {
  if (!accessFor(services, subject).isAdmin)
    throw new NoviError("forbidden", "Only administrators can do this.");
  try {
    await takeAttempt(
      services,
      { name: `form-${action}`, max: 60, windowMs: 60_000 },
      subject.userId,
    );
  } catch (error) {
    if (!isNoviError(error) || error.code !== "rate-limited") throw error;
    throw new NoviError("rate-limited", "Too many requests. Try again in a minute.", {
      details: { retryAfterSeconds: error.details?.retryAfterSeconds ?? 60 },
    });
  }
}

const unavailable = () =>
  new NoviError(
    "datasource-unavailable",
    "Novi could not load the choices. Try again or type a name.",
  );
const unknownList = () => new NoviError("invalid-request", "This form does not offer that list.");

/** Only a list the form actually offers can send a request, with the rest of the form still unfinished. */
function checkList(form: FormSpec, config: FormValue, list: string, schemas?: FormList): void {
  checkFormValue(form, config, new Set(), true);
  const offered = offeredFormList(form, list, config, schemas);
  if (!offered) throw unknownList();
  if (!canListChoices(form, offered, config)) {
    throw new NoviError("invalid-request", "Fill in the connection details first.");
  }
}

/** The service's normal host and redirect rules, with a smaller budget than a sync. */
function forList(service: SyncedContext, request: Request): SyncedContext {
  return {
    ...service,
    heldSecret: request.heldSecret,
    fetch: (url, init) =>
      service.fetch(url, {
        ...init,
        maxBytes: Math.min(ANSWER_BYTES, init.maxBytes ?? ANSWER_BYTES),
        signal: AbortSignal.any([request.signal, init.signal]),
      }),
  };
}

async function prepare(services: Services, { owner, settings, list }: Input) {
  const saved = owner.saved;
  if (owner.kind === "provider") {
    const kind = services.signIn.redirect(owner.type);
    const read = kind?.listChoices;
    if (!kind || !read) throw unknownList();
    const config = { ...settings };
    if (saved) {
      const row = await findProvider(services.db, saved.id);
      if (!row) throw new NoviError("not-found", "There is no such sign-in provider.");
      if (row.type !== owner.type) throw unknownList();
      if (row.revision !== saved.revision)
        throw new NoviError("conflict", "The provider changed. Open it again.");
      const stored = configOf(services, row).secrets;
      for (const key of secretKeys(kind.form)) {
        const secret = stored[key];
        if (config[key] === undefined && secret !== undefined) config[key] = secret;
      }
    }
    checkList(kind.form, config, list);
    const outbound = createOutbound({
      allowedHosts: services.config.allowedHosts,
      loopbackHttp: services.config.signInLoopbackHttp,
      timeoutMs: TIMEOUT_MS,
      maxBytes: ANSWER_BYTES,
    });
    return {
      secrets: secretsOf(kind.form, config),
      ask: (request: Request) =>
        read(
          config,
          (url, init) =>
            outbound.fetch(url, {
              ...init,
              signal: init?.signal
                ? AbortSignal.any([request.signal, init.signal])
                : request.signal,
            }),
          request,
        ),
    };
  }
  const { driver, config, timeZone } = await connectionForm(services, {
    engine: owner.engine,
    settings,
    ...(saved ? { datasourceId: saved.id, settingsVersion: saved.revision } : {}),
  });
  checkList(driver.form, config, list, driver.schemaChoices);
  const engine = engineOf(services.engines, owner.engine);
  const secrets = secretsOf(driver.form, config);
  const kind = engine.synced;
  if (kind?.listChoices) {
    const read = kind.listChoices;
    return {
      secrets,
      ask: (request: Request) =>
        read(config, forList(services.connections.service(), request), request),
    };
  }
  const read = driver.listChoices;
  if (!read) throw unknownList();
  return {
    secrets,
    ask: (request: Request) =>
      read(config, services.connections.formContext(engine, timeZone), request),
  };
}

/**
 * A list belongs only to the open control. Bound the wait even for an owner
 * that ignores cancellation. Neither an owner's error nor a partial name
 * with a credential taken out is ever an answer.
 */
export async function listFormChoices(
  services: Services,
  input: Input,
  stopped: AbortSignal,
): Promise<FormChoices> {
  const { secrets, ask } = await prepare(services, input);
  const signal = AbortSignal.any([stopped, AbortSignal.timeout(TIMEOUT_MS)]);
  const held = new Set(secrets);
  let abort = () => {};
  const failed = new Promise<never>((_, reject) => {
    abort = () => reject(unavailable());
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    const page = await Promise.race([
      failed,
      ask({
        list: input.list,
        search: input.search,
        signal,
        limit: FORM_CHOICE_LIMIT,
        heldSecret: (value) => held.add(value),
      }),
    ]);
    if (page.choices.length > FORM_CHOICE_LIMIT) throw unavailable();
    const { choices, more } = formChoicesSchema.parse(page);
    // A longer credential cannot fit in a name. A very short one cannot be removed safely.
    const known = [...new Set([...held].flatMap((secret) => [secret, secret.trim()]))].filter(
      (secret) => secret !== "" && secret.length <= FORM_CHOICE_LENGTH,
    );
    if (!keepsServiceWords(known)) throw unavailable();
    return {
      choices: [...new Set(choices)].filter(
        (name) =>
          !known.some((secret) => name.includes(secret)) && withoutSecrets(name, known) === name,
      ),
      more,
    };
  } catch {
    // Even a driver's error details and cause can contain credentials. Keep none of the service's text.
    throw unavailable();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
