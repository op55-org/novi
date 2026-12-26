import {
  ADMIN_GROUP_ID,
  type Admission,
  type AttributeMapping,
  DEFAULT_ADMISSION,
  DEFAULT_SESSION_HOURS,
  EVERYONE_GROUP_ID,
  type FormValue,
  type GroupMapping,
  isNoviError,
  isStorable,
  NoviError,
  newId,
  type ProviderCheck,
  type ProviderImpact,
  type ProviderRefusal,
  SETTINGS_UNUSABLE,
  type SecretStates,
  type SignInProvider,
  type SignInProviderKind,
  type SignInProviderSummary,
} from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  checkFormValue,
  savedSecret,
  secretControlKeys,
  splitSecrets,
} from "../datasources/forms.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import {
  groups,
  identities,
  memberships,
  providedAttributes,
  signInProviders,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { callPart, type PartCall } from "../services/parts.ts";
import { readSignInRequired } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { administratorsWhoCanSignIn, assertAdministratorRemains } from "./administrators.ts";
import type { ConfiguredProvider, ProviderAddresses, ProviderConfig } from "./providers.ts";
import {
  capProviderSessions,
  countProviderSessions,
  endProviderSessions,
  isProviderSession,
  noteSessionsEnded,
} from "./sessions.ts";
import { isWayIn, wayInIds } from "./ways-in.ts";

/**
 * Sign-in providers of every shape, for administrators: their rows, their
 * secrets, and the rules that decide who gets in. A provider is added
 * turned off, saved by revision, and enabled apart from saving.
 */

/** A provider's row as the server reads it. */
export type ProviderRow = typeof signInProviders.$inferSelect;

/** What a provider's rules are, as the sign-in decides with them. */
export interface ProviderRules {
  id: string;
  name: string;
  admission: Admission;
  groupMappings: GroupMapping[];
  attributeMappings: AttributeMapping[];
}

export const rulesOf = (row: ProviderRow): ProviderRules => ({
  id: row.id,
  name: row.name,
  admission: row.admission.rules,
  groupMappings: row.groupMappings.mappings,
  attributeMappings: row.attributeMappings.mappings,
});

const secretBinding = (id: string) => ({ entity: "sign-in-provider", id, field: "secrets" });

/** The provider's secret settings, decrypted. */
function openSecrets(
  services: Pick<Services, "secrets">,
  row: ProviderRow,
): Record<string, string> {
  if (row.secret === null) return {};
  const parsed = JSON.parse(services.secrets.open(row.secret, secretBinding(row.id))) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed))
    if (typeof value === "string") out[key] = value;
  return out;
}

function sealSecrets(
  services: Pick<Services, "secrets">,
  id: string,
  secrets: Record<string, string>,
): string | null {
  if (Object.keys(secrets).length === 0) return null;
  return services.secrets.seal(JSON.stringify(secrets), secretBinding(id));
}

/** The provider's saved secrets as a form is told of them, and those this server can read. */
interface SavedSecrets {
  states: SecretStates;
  stored: Record<string, string>;
}

function savedSecrets(
  services: Pick<Services, "secrets">,
  implementation: ConfiguredProvider | undefined,
  row: ProviderRow,
): SavedSecrets {
  const keys = implementation ? secretControlKeys(implementation.form) : [];
  const unset = Object.fromEntries(keys.map((key) => [key, { set: false }]));
  if (row.secret === null) return { states: unset, stored: {} };
  const saved = savedSecret(services.secrets, row.secret, secretBinding(row.id));
  // Sealed together, so unread it does not say which were set: each has to be entered again.
  if (saved.lost)
    return { states: Object.fromEntries(keys.map((key) => [key, saved])), stored: {} };
  const stored = openSecrets(services, row);
  const set = Object.fromEntries(Object.keys(stored).map((key) => [key, saved]));
  return { states: { ...unset, ...set }, stored };
}

/** The configuration its implementation receives. */
export function configOf(
  services: Pick<Services, "secrets" | "config">,
  row: ProviderRow,
): ProviderConfig {
  const { requiredClaim } = row.admission.rules;
  const mappings = [...row.groupMappings.mappings, ...row.attributeMappings.mappings];
  return {
    id: row.id,
    slug: row.slug,
    addresses: addressesOf(services, row.slug),
    revision: row.revision,
    settings: row.settings,
    secrets: openSecrets(services, row),
    claims: [
      ...new Set([
        ...(requiredClaim ? [requiredClaim.claim] : []),
        ...mappings.map((mapping) => mapping.claim),
      ]),
    ],
  };
}

/** Whether its secrets are saved but cannot be read, so no one can sign in through it. */
export const secretsLost = (services: Pick<Services, "secrets">, row: ProviderRow): boolean =>
  row.secret !== null && !services.secrets.canOpen(row.secret, secretBinding(row.id));

/** The addresses of the provider named `slug` in them. */
export function addressesOf(services: Pick<Services, "config">, slug: string): ProviderAddresses {
  const at = `${services.config.site.origin}/auth/${slug}`;
  return { callback: `${at}/callback`, metadata: `${at}/metadata` };
}

export async function findProvider(executor: Executor, id: string): Promise<ProviderRow | null> {
  const [row] = await executor.select().from(signInProviders).where(eq(signInProviders.id, id));
  return row ?? null;
}

async function loadProvider(executor: Executor, id: string): Promise<ProviderRow> {
  const row = await findProvider(executor, id);
  if (!row) throw new NoviError("not-found", "There is no such sign-in provider.");
  return row;
}

function implementationOf(services: Pick<Services, "signIn">, type: string): ConfiguredProvider {
  const implementation = services.signIn.kind(type);
  if (!implementation) {
    throw new NoviError(
      "unsupported",
      "This kind of sign-in provider is not available on this server.",
    );
  }
  return implementation;
}

async function peopleCounts(
  executor: Executor,
  ids: readonly string[],
): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await executor
    .select({ providerId: identities.providerId, count: sql<number>`count(*)::int` })
    .from(identities)
    .where(inIds(identities.providerId, [...ids]))
    .groupBy(identities.providerId);
  return new Map(rows.map((row) => [row.providerId, row.count]));
}

function summaryOf(
  services: Pick<Services, "signIn">,
  row: ProviderRow,
  people: number,
): SignInProviderSummary {
  return {
    id: row.id,
    type: row.type,
    typeName: services.signIn.kind(row.type)?.displayName ?? row.type,
    name: row.name,
    enabled: row.enabled,
    people,
  };
}

async function describe(
  services: Pick<Services, "signIn" | "config" | "secrets">,
  executor: Executor,
  row: ProviderRow,
): Promise<SignInProvider> {
  const people = (await peopleCounts(executor, [row.id])).get(row.id) ?? 0;
  const implementation = services.signIn.kind(row.type);
  const mapped = row.groupMappings.mappings.map((mapping) => mapping.groupId);
  const named =
    mapped.length === 0
      ? new Map<string, string>()
      : new Map(
          (
            await executor
              .select({ id: groups.id, name: groups.name })
              .from(groups)
              .where(inIds(groups.id, [...new Set(mapped)]))
          ).map((group) => [group.id, group.name]),
        );
  return {
    ...summaryOf(services, row, people),
    typeAvailable: implementation !== undefined,
    slug: row.slug,
    registration: implementation?.registration?.(addressesOf(services, row.slug)) ?? [],
    settings: row.settings,
    secrets: savedSecrets(services, implementation, row).states,
    admission: row.admission.rules,
    groupMappings: row.groupMappings.mappings.map((mapping) => ({
      ...mapping,
      groupName: named.get(mapping.groupId) ?? null,
    })),
    attributeMappings: row.attributeMappings.mappings,
    sessionHours: row.sessionHours,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The slug a new provider of `type` is given: the type, then `type-2`, `type-3`, ... */
async function nextSlug(executor: Executor, type: string): Promise<string> {
  const taken = new Set(
    (await executor.select({ slug: signInProviders.slug }).from(signInProviders)).map(
      (row) => row.slug,
    ),
  );
  const base =
    type
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^-+/, "") || "sso";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

export async function listKinds(services: Services): Promise<SignInProviderKind[]> {
  const kinds: SignInProviderKind[] = [];
  for (const kind of services.signIn.kinds()) {
    const slug = await nextSlug(services.db, kind.type);
    kinds.push({
      type: kind.type,
      displayName: kind.displayName,
      shape: kind.shape,
      ...(kind.shape === "credentials" ? { prompt: { name: kind.nameLabel } } : {}),
      form: kind.form,
      slug,
      registration: kind.registration?.(addressesOf(services, slug)) ?? [],
    });
  }
  return kinds;
}

/**
 * What Novi publishes about itself at the address of the provider named
 * `slug`: of the provider there, on or off, or of the kind whose next
 * provider would be given that address, so it can be registered at the
 * provider before it is added here. Null for neither, and for a kind that
 * publishes nothing.
 */
export async function publishedMetadata(
  services: Services,
  slug: string,
): Promise<{ contentType: string; body: string } | null> {
  // No provider has a name the database cannot hold; anyone may ask for one.
  if (!isStorable(slug)) return null;
  const [row] = await services.db
    .select({ type: signInProviders.type })
    .from(signInProviders)
    .where(eq(signInProviders.slug, slug));
  const addresses = addressesOf(services, slug);
  if (row) return services.signIn.redirect(row.type)?.metadata?.(addresses) ?? null;
  for (const kind of services.signIn.kinds()) {
    if (kind.shape !== "redirect" || !kind.metadata) continue;
    if ((await nextSlug(services.db, kind.type)) === slug) return kind.metadata(addresses);
  }
  return null;
}

export async function listProviders(services: Services): Promise<SignInProviderSummary[]> {
  const rows = await services.db.select().from(signInProviders).orderBy(asc(signInProviders.name));
  const counts = await peopleCounts(
    services.db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => summaryOf(services, row, counts.get(row.id) ?? 0));
}

export async function getProvider(services: Services, id: string): Promise<SignInProvider> {
  return describe(services, services.db, await loadProvider(services.db, id));
}

/** Refuses mappings to groups that do not exist, and to Everyone, which holds everyone. */
async function checkGroupMappings(
  executor: Executor,
  mappings: readonly GroupMapping[],
): Promise<void> {
  const ids = [...new Set(mappings.map((mapping) => mapping.groupId))];
  if (ids.includes(EVERYONE_GROUP_ID)) {
    throw new NoviError(
      "invalid-request",
      "Everyone already holds every person; map to another group.",
      {
        details: { field: "groupMappings" },
      },
    );
  }
  if (ids.length === 0) return;
  const found = await executor.select({ id: groups.id }).from(groups).where(inIds(groups.id, ids));
  if (found.length !== ids.length) {
    throw new NoviError("invalid-request", "One of the mapped groups does not exist.", {
      details: { field: "groupMappings" },
    });
  }
}

const UNCHECKED =
  "These settings could not be checked. Look them over and try again. If it goes on, ask whoever runs Novi to look at its log.";

/** How a provider's implementation is called (`callPart`) with `secrets`: its own, and what is as sealed as they are. */
export const providerCall = (
  implementation: ConfiguredProvider,
  secrets: readonly string[],
  failed: string,
): PartCall => ({ failed, secrets, about: { signInProvider: implementation.type } });

/** A provider's settings and secrets. */
interface Settled {
  settings: FormValue;
  secrets: Record<string, string>;
}

/** A saved provider's, for a form that is a change of it, and what the form is told of its secrets. */
interface Saved extends Settled {
  states: SecretStates;
}

function savedOf(
  services: Pick<Services, "secrets">,
  implementation: ConfiguredProvider,
  row: ProviderRow,
): Saved {
  const { states, stored } = savedSecrets(services, implementation, row);
  return { settings: row.settings, secrets: stored, states };
}

/** Settings with no secret beside them: a new provider's, or one whose secrets are all given anew. */
const noneSaved = (settings: FormValue): Saved => ({ settings, secrets: {}, states: {} });

/** Whether a form gives every secret anew: it needs nothing of the old ones, so nothing opens them. */
const givesEverySecret = (implementation: ConfiguredProvider, value: FormValue): boolean =>
  secretControlKeys(implementation.form).every((key) => value[key] !== undefined);

const sameValue = (a: FormValue[string] | undefined, b: FormValue[string] | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A form as read: what will be saved, and the stored secrets it leaves alone, by key. */
interface ReadForm extends Settled {
  kept: readonly string[];
  doubt?: string | undefined;
}

/**
 * The form's value, checked by the form and the kind, with the secrets it
 * will have: those given, and the stored ones it leaves alone. Before it
 * is used, `assertSecretsStay` says whether those may go along.
 */
async function readForm(
  services: Services,
  implementation: ConfiguredProvider,
  value: FormValue,
  saved: Saved = noneSaved({}),
): Promise<ReadForm> {
  checkFormValue(implementation.form, value, saved.states);
  const split = splitSecrets(implementation.form, value);
  const secrets = { ...saved.secrets };
  for (const [key, secret] of Object.entries(split.secrets)) {
    if (secret === null) delete secrets[key];
    else secrets[key] = secret;
  }
  const call = providerCall(implementation, Object.values(secrets), UNCHECKED);
  const { settings, doubt } = await callPart(services, call, () =>
    implementation.normalize(services, split.settings, secrets),
  );
  const kept = Object.keys(saved.secrets).filter(
    (key) => secrets[key] !== undefined && split.secrets[key] === undefined,
  );
  return { settings, secrets, kept, doubt };
}

/**
 * Refuses a form that would send a stored secret somewhere it was not
 * entered for: one that changes the settings that say where secrets go
 * (the kind's `resetOn`) and leaves one alone. It is asked for again.
 */
function assertSecretsStay(
  implementation: ConfiguredProvider,
  from: FormValue,
  form: ReadForm,
): void {
  const moved = implementation.resetOn?.find((key) => !sameValue(form.settings[key], from[key]));
  const [kept] = form.kept;
  if (moved === undefined || kept === undefined) return;
  throw new NoviError(
    "invalid-request",
    `The ${labelOf(implementation, moved)} changed. Enter the ${labelOf(implementation, kept)} again, so it goes only where you mean it to.`,
    { details: { field: kept } },
  );
}

const slugTaken = () =>
  new NoviError(
    "conflict",
    "Another provider took this address while you were setting this one up. Start again to get a new one.",
  );

export async function createProvider(
  services: Services,
  actor: Actor,
  input: {
    type: string;
    slug: string;
    name: string;
    settings: FormValue;
    admission?: Admission | undefined;
    groupMappings?: GroupMapping[] | undefined;
    attributeMappings?: AttributeMapping[] | undefined;
    sessionHours?: number | undefined;
  },
): Promise<SignInProvider> {
  const implementation = implementationOf(services, input.type);
  const { settings, secrets } = await readForm(services, implementation, input.settings);
  return transaction(services.db, async (tx) => {
    await checkGroupMappings(tx, input.groupMappings ?? []);
    const now = services.clock.now();
    const id = newId(now.getTime());
    try {
      await tx.insert(signInProviders).values({
        id,
        type: input.type,
        name: input.name,
        slug: input.slug,
        enabled: false,
        settings,
        secret: sealSecrets(services, id, secrets),
        admission: { version: 1, rules: input.admission ?? DEFAULT_ADMISSION },
        groupMappings: { version: 1, mappings: input.groupMappings ?? [] },
        attributeMappings: { version: 1, mappings: input.attributeMappings ?? [] },
        sessionHours: input.sessionHours ?? DEFAULT_SESSION_HOURS,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw slugTaken();
      throw error;
    }
    await audit(services, tx, actor, {
      action: "sign-in-provider.create",
      entityType: "sign-in-provider",
      entityId: id,
      details: { type: input.type, name: input.name },
    });
    return describe(services, tx, await loadProvider(tx, id));
  });
}

export async function updateProvider(
  services: Services,
  actor: Actor,
  id: string,
  changes: {
    revision: number;
    name?: string | undefined;
    settings?: FormValue | undefined;
    admission?: Admission | undefined;
    groupMappings?: GroupMapping[] | undefined;
    attributeMappings?: AttributeMapping[] | undefined;
    sessionHours?: number | undefined;
    evenIfUnusable?: boolean | undefined;
  },
): Promise<SignInProvider> {
  const read = await loadProvider(services.db, id);
  const implementation = implementationOf(services, read.type);
  // Read and checked before the transaction: normalizing may be slow. Compared again under the lock.
  const { settings: given } = changes;
  const form =
    given === undefined
      ? null
      : await readForm(
          services,
          implementation,
          given,
          givesEverySecret(implementation, given)
            ? noneSaved(read.settings)
            : savedOf(services, implementation, read),
        );
  const cannot =
    form === null ? null : (implementation.cannotUse?.(services, form.settings) ?? null);
  return transaction(services.db, async (tx) => {
    // It can end a way in, as turning a provider off does: held first, as there.
    if (cannot !== null) await tx.execute(sql`select pg_advisory_xact_lock(${SIGN_IN_LOCK})`);
    const [current] = await tx
      .select()
      .from(signInProviders)
      .where(eq(signInProviders.id, id))
      .for("update");
    if (!current) throw new NoviError("not-found", "There is no such sign-in provider.");
    if (current.revision !== changes.revision) {
      throw new NoviError(
        "conflict",
        `Someone changed ${current.name} while you were editing. Reload it and make your changes again.`,
      );
    }
    if (form !== null) {
      // First, since a secret entered again would not let that change through.
      await assertSubjectsKept(tx, implementation, current, form.settings);
      assertSecretsStay(implementation, current.settings, form);
    }
    if (changes.groupMappings !== undefined) await checkGroupMappings(tx, changes.groupMappings);
    const maps = (all: readonly GroupMapping[]) => all.some((m) => m.groupId === ADMIN_GROUP_ID);
    // Nothing mapped to Administrators any more: what it gave there goes at each next sign-in.
    const unmaps =
      changes.groupMappings !== undefined &&
      maps(current.groupMappings.mappings) &&
      !maps(changes.groupMappings);
    const endsWayIn = cannot !== null && isWayIn(services, current);
    if (endsWayIn) {
      await assertNotLastRequired(services, tx, id, "given settings no one can sign in with");
    }
    if (endsWayIn || unmaps) {
      // Counted together: either alone may leave an administrator whom the other takes away.
      await assertAdministratorRemains(
        services,
        tx,
        { provider: { providerId: id, signIn: endsWayIn, memberships: unmaps } },
        endsWayIn
          ? `Giving ${current.name} settings no one can sign in with`
          : `Mapping nothing to Administrators from ${current.name}`,
      );
    }
    if (endsWayIn && changes.evenIfUnusable !== true) {
      throw new NoviError(
        "conflict",
        `No one could sign in through ${current.name} with these settings. ${cannot}`,
        { details: { reason: SETTINGS_UNUSABLE } },
      );
    }
    const now = services.clock.now();
    await tx
      .update(signInProviders)
      .set({
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(form !== null
          ? { settings: form.settings, secret: sealSecrets(services, id, form.secrets) }
          : {}),
        ...(changes.admission !== undefined
          ? { admission: { version: 1 as const, rules: changes.admission } }
          : {}),
        ...(changes.groupMappings !== undefined
          ? { groupMappings: { version: 1 as const, mappings: changes.groupMappings } }
          : {}),
        ...(changes.attributeMappings !== undefined
          ? { attributeMappings: { version: 1 as const, mappings: changes.attributeMappings } }
          : {}),
        ...(changes.sessionHours !== undefined ? { sessionHours: changes.sessionHours } : {}),
        revision: current.revision + 1,
        updatedAt: now,
      })
      .where(eq(signInProviders.id, id));
    // A shorter lifetime holds for the sessions already begun through it too.
    if (changes.sessionHours !== undefined && changes.sessionHours < current.sessionHours) {
      await capProviderSessions(tx, id, changes.sessionHours * 60 * 60_000);
    }
    await audit(services, tx, actor, {
      action: "sign-in-provider.update",
      entityType: "sign-in-provider",
      entityId: id,
      details: {
        changed: Object.keys(changes).filter(
          (key) => key !== "revision" && key !== "evenIfUnusable",
        ),
      },
    });
    return describe(services, tx, await loadProvider(tx, id));
  });
}

/**
 * Refuses a change of the settings that say whose subjects the provider's
 * identities are, while anyone has one: the same subject at another
 * issuer is another person.
 */
async function assertSubjectsKept(
  executor: Executor,
  implementation: ConfiguredProvider,
  current: ProviderRow,
  settings: FormValue,
): Promise<void> {
  const changed = implementation.identifies.filter(
    (key) => !sameValue(current.settings[key], settings[key]),
  );
  if (changed.length === 0) return;
  const people = (await peopleCounts(executor, [current.id])).get(current.id) ?? 0;
  if (people === 0) return;
  const labels = changed.map((key) => labelOf(implementation, key));
  throw new NoviError(
    "conflict",
    `${people === 1 ? "One person signs" : `${people} people sign`} in through ${current.name} as who its ${labels.join(" and ")} say${labels.length === 1 ? "s" : ""}, so ${labels.length === 1 ? "it does" : "they do"} not change. To use another, add a new provider; people move to it by being connected there.`,
    { details: { field: changed[0] ?? "settings" } },
  );
}

/** A form control's label in lower case, for a sentence: "issuer", "client ID". */
function labelOf(implementation: ConfiguredProvider, key: string): string {
  for (const section of implementation.form.sections) {
    for (const control of section.controls) {
      if (control.key === key)
        return control.label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
    }
  }
  return key;
}

/** Serializes changes to which providers are enabled and whether one is required; an arbitrary constant. */
export const SIGN_IN_LOCK = 7_366_840_114;

/** Whether `id` is the only provider people can sign in through while single sign-on is required. */
async function isLastRequired(
  services: Services,
  executor: Executor,
  id: string,
): Promise<boolean> {
  if (!(await readSignInRequired(executor))) return false;
  const ways = await wayInIds(services, executor);
  return ways.length === 1 && ways[0] === id;
}

/** Refuses when `id` is the only way in while single sign-on is required. */
async function assertNotLastRequired(
  services: Services,
  executor: Executor,
  id: string,
  verb: string,
): Promise<void> {
  if (await isLastRequired(services, executor, id)) {
    throw new NoviError(
      "conflict",
      `Single sign-on is required and this is the only provider people can sign in through, so it cannot be ${verb}. Stop requiring single sign-on first.`,
    );
  }
}

/** A provider's row, locked for a change that turns it off or removes it. */
async function lockProvider(executor: Executor, id: string): Promise<ProviderRow> {
  const [row] = await executor
    .select()
    .from(signInProviders)
    .where(eq(signInProviders.id, id))
    .for("update");
  if (!row) throw new NoviError("not-found", "There is no such sign-in provider.");
  return row;
}

/**
 * Turns a provider on or off. Turning it on is refused where this server
 * cannot use it (its kind's `cannotUse`). Turning it off ends the sessions
 * begun through it, and is refused when it is the only way in while single
 * sign-on is required, or when no administrator who can sign in would be
 * left.
 */
export async function setProviderEnabled(
  services: Services,
  actor: Actor,
  id: string,
  enabled: boolean,
): Promise<SignInProvider> {
  return transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SIGN_IN_LOCK})`);
    // Held before the administrators' lock, as a sign-in through it holds it first.
    const current = await lockProvider(tx, id);
    if (enabled) {
      const cannot = implementationOf(services, current.type).cannotUse?.(
        services,
        current.settings,
      );
      if (cannot) throw new NoviError("conflict", cannot);
    }
    let signedOut = 0;
    if (!enabled && current.enabled) {
      await assertNotLastRequired(services, tx, id, "turned off");
      await assertAdministratorRemains(
        services,
        tx,
        { provider: { providerId: id, signIn: true, memberships: false } },
        `Turning ${current.name} off`,
      );
      const ended = await endProviderSessions(tx, id);
      await noteSessionsEnded(tx, ended);
      signedOut = ended.length;
    }
    if (current.enabled !== enabled) {
      await tx
        .update(signInProviders)
        .set({ enabled, updatedAt: services.clock.now() })
        .where(eq(signInProviders.id, id));
      await audit(services, tx, actor, {
        action: enabled ? "sign-in-provider.enable" : "sign-in-provider.disable",
        entityType: "sign-in-provider",
        entityId: id,
        ...(enabled ? {} : { details: { signedOut } }),
      });
    }
    return describe(services, tx, await loadProvider(tx, id));
  });
}

/**
 * Deletes a provider. Its identities, attempts, the sessions begun through
 * it, and the memberships it gave go with it (each membership audited as
 * one removed by hand is); the attributes it gave are removed from their
 * people, whose revisions are raised. Refused when it is the only way in
 * while single sign-on is required, or when no administrator who can sign
 * in would be left.
 */
export async function deleteProvider(services: Services, actor: Actor, id: string): Promise<void> {
  await transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SIGN_IN_LOCK})`);
    // Locked in the order a sign-in and a change of a person lock them: the provider, the
    // people it changes, their memberships, and then the administrators' lock.
    const current = await lockProvider(tx, id);
    await assertNotLastRequired(services, tx, id, "deleted");
    await tx
      .select({ id: users.id })
      .from(users)
      .where(
        sql`${users.id} in (
          select user_id from memberships where provider_id = ${id}
          union select user_id from provided_attributes where provider_id = ${id}
          union select user_id from identities where provider_id = ${id})`,
      )
      .orderBy(asc(users.id))
      .for("update");
    const given = await tx
      .select({ groupId: memberships.groupId, userId: memberships.userId })
      .from(memberships)
      .where(eq(memberships.providerId, id))
      .orderBy(asc(memberships.userId), asc(memberships.groupId))
      .for("update");
    await assertAdministratorRemains(
      services,
      tx,
      { provider: { providerId: id, signIn: true, memberships: true } },
      `Deleting ${current.name}`,
    );
    const ended = await endProviderSessions(tx, id);
    await noteSessionsEnded(tx, ended);
    const signedOut = ended.length;
    const attributesGiven = await tx
      .select({ userId: providedAttributes.userId, name: providedAttributes.name })
      .from(providedAttributes)
      .where(eq(providedAttributes.providerId, id));
    const byUser = new Map<string, string[]>();
    for (const row of attributesGiven) {
      byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.name]);
    }
    for (const [userId, names] of byUser) {
      const [user] = await tx
        .select({ attributes: users.attributes })
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!user) continue;
      const attributes = { ...user.attributes };
      for (const name of names) delete attributes[name];
      await tx
        .update(users)
        .set({ attributes, updatedAt: services.clock.now() })
        .where(eq(users.id, userId));
    }
    // Everyone whose groups or attributes it gave changes with it.
    await tx.execute(sql`
      update users set revision = revision + 1
      where id in (
        select user_id from memberships where provider_id = ${id}
        union select user_id from provided_attributes where provider_id = ${id}
      )`);
    await tx.delete(signInProviders).where(eq(signInProviders.id, id));
    for (const membership of given) {
      await audit(services, tx, actor, {
        action: "group.remove-member",
        entityType: "group",
        entityId: membership.groupId,
        details: { userId: membership.userId, providerId: id },
      });
    }
    await audit(services, tx, actor, {
      action: "sign-in-provider.delete",
      entityType: "sign-in-provider",
      entityId: id,
      details: {
        name: current.name,
        signedOut,
        memberships: given.length,
        attributes: attributesGiven.length,
      },
    });
  });
}

/**
 * What turning a provider off or deleting it would do now, for its
 * confirmation. `sessionId` is the asking administrator's session, if any.
 */
export async function providerImpact(
  services: Services,
  id: string,
  sessionId: string | null,
): Promise<ProviderImpact> {
  return services.db.transaction(
    async (tx) => {
      const current = await loadProvider(tx, id);
      const required = await readSignInRequired(tx);
      const ways = await wayInIds(services, tx);
      const others = ways.filter((way) => way !== id);
      const [lose] = await tx
        .select({ count: sql<number>`count(distinct ${identities.userId})::int` })
        .from(identities)
        .innerJoin(users, eq(users.id, identities.userId))
        .where(
          and(
            eq(identities.providerId, id),
            eq(users.active, true),
            required ? undefined : sql`${users.passwordHash} is null`,
            // One that signs no one in now takes no way in with it.
            ways.includes(id) ? undefined : sql`false`,
            sql`not exists (
              select 1 from identities o
              where o.user_id = ${identities.userId} and ${inIds(sql.raw("o.provider_id"), others)})`,
          ),
        );
      const given = await tx
        .select({ id: groups.id, name: groups.name, count: sql<number>`count(*)::int` })
        .from(memberships)
        .innerJoin(groups, eq(groups.id, memberships.groupId))
        .where(eq(memberships.providerId, id))
        .groupBy(groups.id, groups.name)
        .orderBy(asc(groups.name));
      const [attributes] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(providedAttributes)
        .where(eq(providedAttributes.providerId, id));
      // Counted without the administrators' lock: the change itself counts again under it.
      const now = (await administratorsWhoCanSignIn(services, tx, null)).length;
      const strands = async (memberships: boolean) =>
        now > 0 &&
        (
          await administratorsWhoCanSignIn(services, tx, {
            provider: { providerId: id, signIn: true, memberships },
          })
        ).length === 0;
      const last = await isLastRequired(services, tx, id);
      const refusal = async (memberships: boolean): Promise<ProviderRefusal | null> =>
        last ? "required" : (await strands(memberships)) ? "last-administrator" : null;
      return {
        signedOut: await countProviderSessions(tx, id),
        endsYourSession: sessionId !== null && (await isProviderSession(tx, id, sessionId)),
        loseWayIn: lose?.count ?? 0,
        memberships: given.reduce((sum, group) => sum + group.count, 0),
        groups: given.map((group) => ({ id: group.id, name: group.name })),
        attributes: attributes?.count ?? 0,
        refused: {
          turnOff: current.enabled ? await refusal(false) : null,
          delete: await refusal(true),
        },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Asks a provider about itself with settings not saved yet: a new one's,
 * or a change of a saved one's, whose stored secrets stand in for those
 * left alone. What the form or the kind refuses, or this server cannot
 * use, is what is wrong.
 */
export async function checkProvider(
  services: Services,
  input: {
    type: string;
    settings: FormValue;
    saved?: { id: string; revision: number } | undefined;
  },
): Promise<ProviderCheck> {
  const implementation = implementationOf(services, input.type);
  let saved: Saved | undefined;
  if (input.saved) {
    const row = await loadProvider(services.db, input.saved.id);
    if (row.type !== input.type || row.revision !== input.saved.revision) {
      throw new NoviError(
        "conflict",
        `Someone changed ${row.name} while you were editing. Reload it and make your changes again.`,
      );
    }
    saved = givesEverySecret(implementation, input.settings)
      ? noneSaved(row.settings)
      : savedOf(services, implementation, row);
  }
  let form: ReadForm;
  try {
    form = await readForm(services, implementation, input.settings, saved);
    if (saved) assertSecretsStay(implementation, saved.settings, form);
  } catch (error) {
    if (isNoviError(error) && error.code === "invalid-request") {
      return { ok: false, problem: error.message };
    }
    throw error;
  }
  const problem = implementation.cannotUse?.(services, form.settings) ?? form.doubt;
  if (problem) return { ok: false, problem };
  const call = providerCall(implementation, Object.values(form.secrets), UNCHECKED);
  return callPart(services, call, () =>
    implementation.check(services, form.settings, form.secrets),
  );
}
