import {
  type Admission,
  type AttributeMapping,
  admissionSchema,
  attributeMappingSchema,
  DEFAULT_SESSION_HOURS,
  type FormSpec,
  type FormValue,
  type GroupMapping,
  groupMappingSchema,
  normalizeEmail,
  type RouteInput,
  type SignInProvider,
  type signInProviderRoutes,
} from "@novi/core";
import { type ConflictChange, shortValues } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { formControls, formValueToSubmit, initialFormValue } from "../../../ui/formValue.ts";

/**
 * A provider's page as its form holds it while it is changed, and what
 * saving sends: only what changed, with the revision of the read the
 * changes were started from, so a save over someone else's change meets
 * the server's conflict. Changes can be moved onto a newer read.
 */

let next = 0;
/** A key for a row, stable across edits, for React. */
export const rowKey = () => `row-${++next}`;

export interface GroupRow extends GroupMapping {
  key: string;
}

export interface AttributeRow extends AttributeMapping {
  key: string;
}

/** What a provider's form holds. */
export interface ProviderDraft {
  name: string;
  /** Its kind's form's value; secrets absent unless replaced or removed. */
  settings: FormValue;
  newPeople: Admission["newPeople"];
  domains: string[];
  /** A domain typed and not entered yet; it counts as one. */
  domainTyping: string;
  existingAccounts: boolean;
  /** Whether the provider's addresses at the domains count as verified when it does not say. */
  vouches: boolean;
  /** A claim that must hold for anyone to sign in; null for none. */
  requiredClaim: { claim: string; value: string } | null;
  groupMappings: GroupRow[];
  attributeMappings: AttributeRow[];
  /** How long a sign-in through it lasts, in hours. */
  sessionHours: number;
}

/** A provider as its form starts; a new one has only its name and settings. */
export function draftOf(spec: FormSpec, provider?: SignInProvider): ProviderDraft {
  const admission = provider?.admission;
  return {
    name: provider?.name ?? "",
    settings: initialFormValue(spec, provider?.settings),
    newPeople: admission?.newPeople ?? "none",
    domains: admission?.domains ?? [],
    domainTyping: "",
    existingAccounts: admission?.existingAccounts ?? false,
    vouches: admission?.vouches ?? false,
    requiredClaim: admission?.requiredClaim ?? null,
    groupMappings: (provider?.groupMappings ?? []).map(({ claim, value, groupId }) => ({
      key: rowKey(),
      claim,
      value,
      groupId,
    })),
    attributeMappings: (provider?.attributeMappings ?? []).map(({ claim, attribute }) => ({
      key: rowKey(),
      claim,
      attribute,
    })),
    sessionHours: provider?.sessionHours ?? DEFAULT_SESSION_HOURS,
  };
}

/** The domains a draft names, with the one being typed. */
function domainsOf(draft: ProviderDraft): string[] {
  const typed = draft.domainTyping.trim();
  return typed === "" ? draft.domains : [...draft.domains, typed];
}

/** The admission rules a draft holds, as the API takes them (unchecked). */
export function admissionOf(draft: ProviderDraft): Admission {
  return {
    newPeople: draft.newPeople,
    // Folded as the server folds them: ASCII letters only, so a look-alike is refused, not changed.
    domains: domainsOf(draft).map((domain) => normalizeEmail(domain.trim())),
    requiredClaim: draft.requiredClaim
      ? { claim: draft.requiredClaim.claim.trim(), value: draft.requiredClaim.value }
      : null,
    existingAccounts: draft.existingAccounts,
    vouches: draft.vouches,
  };
}

const groupsOf = (draft: ProviderDraft): GroupMapping[] =>
  draft.groupMappings.map(({ claim, value, groupId }) => ({ claim: claim.trim(), value, groupId }));

const attributesOf = (draft: ProviderDraft): AttributeMapping[] =>
  draft.attributeMappings.map(({ claim, attribute }) => ({
    claim: claim.trim(),
    attribute: attribute.trim(),
  }));

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export type ProviderUpdate = Omit<
  NonNullable<RouteInput<typeof signInProviderRoutes.update>["body"]>,
  "revision"
>;

/** What saving `draft` over `base` sends, besides the revision: only what differs. */
export function changesOf(spec: FormSpec, base: SignInProvider, draft: ProviderDraft) {
  const from = draftOf(spec, base);
  const out: ProviderUpdate = {};
  if (draft.name.trim() !== base.name) out.name = draft.name.trim();
  const settings = formValueToSubmit(spec, draft.settings);
  if (!same(settings, formValueToSubmit(spec, from.settings))) out.settings = settings;
  const admission = admissionOf(draft);
  if (!same(admission, admissionOf(from))) out.admission = admission;
  const groups = groupsOf(draft);
  if (!same(groups, groupsOf(from))) out.groupMappings = groups;
  const attributes = attributesOf(draft);
  if (!same(attributes, attributesOf(from))) out.attributeMappings = attributes;
  if (draft.sessionHours !== from.sessionHours) out.sessionHours = draft.sessionHours;
  return out;
}

/** What is wrong with a draft's rules, by part, before it is sent. */
export interface RuleErrors {
  domains?: string;
  requiredClaim?: string;
  /** By row key. */
  groups: Map<string, string>;
  attributes: Map<string, string>;
}

/** Checks a draft's rules with the API's own schemas. */
export function ruleErrors(draft: ProviderDraft): RuleErrors {
  const errors: RuleErrors = { groups: new Map(), attributes: new Map() };
  const admission = admissionSchema.safeParse(admissionOf(draft));
  if (!admission.success) {
    for (const issue of admission.error.issues) {
      const part = issue.path[0];
      if (part === "requiredClaim" && errors.requiredClaim === undefined) {
        errors.requiredClaim =
          issue.path[1] === "value" ? t("Give the claim a value.") : issue.message;
      } else if (errors.domains === undefined) {
        errors.domains = issue.message;
      }
    }
  }
  const seenGroups = new Set<string>();
  for (const row of draft.groupMappings) {
    const parsed = groupMappingSchema.safeParse({
      claim: row.claim.trim(),
      value: row.value,
      groupId: row.groupId,
    });
    const id = JSON.stringify([row.claim.trim(), row.value, row.groupId]);
    if (row.claim.trim() === "") errors.groups.set(row.key, t("Name a claim."));
    else if (row.value === "") errors.groups.set(row.key, t("Give the claim a value."));
    else if (row.groupId === "") errors.groups.set(row.key, t("Choose a group."));
    else if (!parsed.success) errors.groups.set(row.key, parsed.error.issues[0]?.message ?? "");
    else if (seenGroups.has(id)) errors.groups.set(row.key, t("This is mapped already."));
    seenGroups.add(id);
  }
  const seenAttributes = new Set<string>();
  for (const row of draft.attributeMappings) {
    const attribute = row.attribute.trim();
    const parsed = attributeMappingSchema.safeParse({ claim: row.claim, attribute });
    if (row.claim.trim() === "") errors.attributes.set(row.key, t("Name a claim."));
    else if (attribute === "") errors.attributes.set(row.key, t("Name the attribute."));
    else if (!parsed.success)
      errors.attributes.set(row.key, t("Attribute names are letters, digits, _, . and -."));
    else if (seenAttributes.has(attribute))
      errors.attributes.set(row.key, t("Give each attribute one claim."));
    seenAttributes.add(attribute);
  }
  return errors;
}

/** Whether a draft's rules can be sent. */
export function rulesReady(errors: RuleErrors): boolean {
  return (
    errors.domains === undefined &&
    errors.requiredClaim === undefined &&
    errors.groups.size === 0 &&
    errors.attributes.size === 0
  );
}

/**
 * `mine`, made from `from`, moved onto `to`: each part changed here stays
 * as changed, every other part and setting is as `to` has it.
 */
export function rebaseDraft(from: ProviderDraft, mine: ProviderDraft, to: ProviderDraft) {
  const settings: Record<string, FormValue[string]> = { ...to.settings };
  for (const key of new Set([...Object.keys(from.settings), ...Object.keys(mine.settings)])) {
    if (same(mine.settings[key], from.settings[key])) continue;
    const value = mine.settings[key];
    if (value === undefined) delete settings[key];
    else settings[key] = value;
  }
  const admissionMine = admissionOf(mine);
  const keepAdmission = !same(admissionMine, admissionOf(from));
  const groupsChanged = !same(groupsOf(mine), groupsOf(from));
  const attributesChanged = !same(attributesOf(mine), attributesOf(from));
  return {
    name: mine.name.trim() === from.name ? to.name : mine.name,
    settings,
    newPeople: keepAdmission ? mine.newPeople : to.newPeople,
    domains: keepAdmission ? mine.domains : to.domains,
    domainTyping: keepAdmission ? mine.domainTyping : to.domainTyping,
    existingAccounts: keepAdmission ? mine.existingAccounts : to.existingAccounts,
    vouches: keepAdmission ? mine.vouches : to.vouches,
    requiredClaim: keepAdmission ? mine.requiredClaim : to.requiredClaim,
    groupMappings: groupsChanged ? mine.groupMappings : to.groupMappings,
    attributeMappings: attributesChanged ? mine.attributeMappings : to.attributeMappings,
    sessionHours: mine.sessionHours !== from.sessionHours ? mine.sessionHours : to.sessionHours,
  } satisfies ProviderDraft;
}

/**
 * What differs between two reads of a provider, by the labels its page
 * shows; the name, each setting but a secret, and how long a session lasts
 * with the person's value (`yours`) and theirs where they are short text.
 */
export function changedBetween(
  spec: FormSpec,
  before: SignInProvider,
  after: SignInProvider,
  yours: Pick<ProviderDraft, "name" | "settings" | "sessionHours">,
) {
  const labels: (string | ConflictChange)[] = [];
  if (before.name !== after.name) {
    labels.push({ label: t("Name"), values: shortValues(yours.name, after.name) });
  }
  for (const control of formControls(spec)) {
    // A secret is never sent back: only whether one is stored can differ.
    const changed =
      control.kind === "secret"
        ? before.secrets[control.key]?.set !== after.secrets[control.key]?.set
        : !same(before.settings[control.key], after.settings[control.key]);
    if (!changed) continue;
    labels.push(
      control.kind === "secret"
        ? control.label
        : {
            label: control.label,
            values: shortValues(yours.settings[control.key], after.settings[control.key]),
          },
    );
  }
  if (!same(before.admission, after.admission)) labels.push(t("Who gets an account"));
  if (!same(before.groupMappings, after.groupMappings)) labels.push(t("Groups from claims"));
  if (!same(before.attributeMappings, after.attributeMappings)) {
    labels.push(t("Attributes from claims"));
  }
  if (before.sessionHours !== after.sessionHours) {
    labels.push({
      label: t("Sign in again after"),
      values: shortValues(yours.sessionHours, after.sessionHours),
    });
  }
  // A new revision with nothing to show replaced a secret with another.
  if (labels.length === 0) labels.push(t("Settings"));
  return labels;
}
