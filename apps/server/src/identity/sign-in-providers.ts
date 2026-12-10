import {
  type Admission,
  type AttributeMapping,
  DEFAULT_ADMISSION,
  EVERYONE_GROUP_ID,
  type FormValue,
  type GroupMapping,
  NoviError,
  newId,
  type ProviderCheck,
  type SignInProvider,
  type SignInProviderKind,
  type SignInProviderSummary,
} from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import { checkFormValue, secretControlKeys, splitSecrets } from "../datasources/forms.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { groups, identities, providedAttributes, signInProviders, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { readSignInRequired } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import type { RedirectProvider, RedirectProviderConfig } from "./providers.ts";

/**
 * Sign-in providers that redirect, for administrators: their rows, their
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

/** The configuration its implementation receives. */
export function configOf(
  services: Pick<Services, "secrets">,
  row: ProviderRow,
): RedirectProviderConfig {
  return {
    id: row.id,
    slug: row.slug,
    revision: row.revision,
    settings: row.settings,
    secrets: openSecrets(services, row),
  };
}

/** The one address to register at the provider. */
export function callbackUrl(services: Pick<Services, "config">, slug: string): string {
  return `${services.config.site.origin}/auth/${slug}/callback`;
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

function implementationOf(services: Pick<Services, "signIn">, type: string): RedirectProvider {
  const implementation = services.signIn.redirect(type);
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
    typeName: services.signIn.redirect(row.type)?.displayName ?? row.type,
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
  const implementation = services.signIn.redirect(row.type);
  const secretKeys = new Set(implementation ? secretControlKeys(implementation.form) : []);
  const stored = openSecrets(services, row);
  for (const key of Object.keys(stored)) secretKeys.add(key);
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
    callbackUrl: callbackUrl(services, row.slug),
    settings: row.settings,
    secrets: Object.fromEntries([...secretKeys].map((key) => [key, { set: key in stored }])),
    admission: row.admission.rules,
    groupMappings: row.groupMappings.mappings.map((mapping) => ({
      ...mapping,
      groupName: named.get(mapping.groupId) ?? null,
    })),
    attributeMappings: row.attributeMappings.mappings,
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
  for (const provider of services.signIn.list()) {
    if (provider.shape !== "redirect") continue;
    const slug = await nextSlug(services.db, provider.type);
    kinds.push({
      type: provider.type,
      displayName: provider.displayName,
      form: provider.form,
      slug,
      callbackUrl: callbackUrl(services, slug),
    });
  }
  return kinds;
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

/**
 * The form's value, checked by the form and the kind, with the secrets it
 * will have: those given, and the stored ones it leaves alone.
 */
async function readForm(
  services: Services,
  implementation: RedirectProvider,
  value: FormValue,
  stored: Record<string, string>,
): Promise<{ settings: FormValue; secrets: Record<string, string> }> {
  checkFormValue(implementation.form, value, new Set(Object.keys(stored)));
  const split = splitSecrets(implementation.form, value);
  const secrets = { ...stored };
  for (const [key, secret] of Object.entries(split.secrets)) {
    if (secret === null) delete secrets[key];
    else secrets[key] = secret;
  }
  const settings = await implementation.normalize(services, split.settings, secrets);
  return { settings, secrets };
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
  },
): Promise<SignInProvider> {
  const implementation = implementationOf(services, input.type);
  const { settings, secrets } = await readForm(services, implementation, input.settings, {});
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
  },
): Promise<SignInProvider> {
  const read = await loadProvider(services.db, id);
  const implementation = implementationOf(services, read.type);
  // Read and checked before the transaction: normalizing may be slow. Compared again under the lock.
  const form =
    changes.settings === undefined
      ? null
      : await readForm(services, implementation, changes.settings, openSecrets(services, read));
  return transaction(services.db, async (tx) => {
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
    if (changes.groupMappings !== undefined) await checkGroupMappings(tx, changes.groupMappings);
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
        revision: current.revision + 1,
        updatedAt: now,
      })
      .where(eq(signInProviders.id, id));
    await audit(services, tx, actor, {
      action: "sign-in-provider.update",
      entityType: "sign-in-provider",
      entityId: id,
      details: { changed: Object.keys(changes).filter((key) => key !== "revision") },
    });
    return describe(services, tx, await loadProvider(tx, id));
  });
}

/** Serializes changes to which providers are enabled and whether one is required; an arbitrary constant. */
export const SIGN_IN_LOCK = 7_366_840_114;

/** Refuses when `id` is the last enabled provider while single sign-on is required. */
async function assertNotLastRequired(executor: Executor, id: string, verb: string): Promise<void> {
  if (!(await readSignInRequired(executor))) return;
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(signInProviders)
    .where(and(eq(signInProviders.enabled, true), sql`${signInProviders.id} <> ${id}`));
  if ((row?.count ?? 0) === 0) {
    throw new NoviError(
      "conflict",
      `Single sign-on is required and this is the only provider enabled, so it cannot be ${verb}. Stop requiring single sign-on first.`,
    );
  }
}

export async function setProviderEnabled(
  services: Services,
  actor: Actor,
  id: string,
  enabled: boolean,
): Promise<SignInProvider> {
  return transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SIGN_IN_LOCK})`);
    const current = await loadProvider(tx, id);
    if (enabled) implementationOf(services, current.type);
    if (!enabled && current.enabled) await assertNotLastRequired(tx, id, "turned off");
    if (current.enabled !== enabled) {
      await tx
        .update(signInProviders)
        .set({ enabled, updatedAt: services.clock.now() })
        .where(eq(signInProviders.id, id));
      await audit(services, tx, actor, {
        action: enabled ? "sign-in-provider.enable" : "sign-in-provider.disable",
        entityType: "sign-in-provider",
        entityId: id,
      });
    }
    return describe(services, tx, await loadProvider(tx, id));
  });
}

/**
 * Deletes a provider. Its identities, attempts, and the memberships it gave
 * go with it; the attributes it gave are removed from their people, whose
 * revisions are raised.
 */
export async function deleteProvider(services: Services, actor: Actor, id: string): Promise<void> {
  await transaction(services.db, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SIGN_IN_LOCK})`);
    const current = await loadProvider(tx, id);
    if (current.enabled) await assertNotLastRequired(tx, id, "deleted");
    const given = await tx
      .select({ userId: providedAttributes.userId, name: providedAttributes.name })
      .from(providedAttributes)
      .where(eq(providedAttributes.providerId, id));
    const byUser = new Map<string, string[]>();
    for (const row of given) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.name]);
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
    await audit(services, tx, actor, {
      action: "sign-in-provider.delete",
      entityType: "sign-in-provider",
      entityId: id,
      details: { name: current.name },
    });
  });
}

/** Checks unsaved settings of a kind against what the provider publishes. */
export async function checkProvider(
  services: Services,
  input: { type: string; settings: FormValue },
): Promise<ProviderCheck> {
  const implementation = implementationOf(services, input.type);
  const { settings } = splitSecrets(implementation.form, input.settings);
  return implementation.check(services, settings);
}
