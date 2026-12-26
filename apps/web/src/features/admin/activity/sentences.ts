import {
  type ActivityEvent,
  type AgentSettings,
  type AuditAction,
  agentSettingChangeSchema,
  type InstanceSettings,
  type Json,
  largeTablePeriodSchema,
  settingChangeSchema,
  withHiddenCharactersAs,
} from "@novi/core";
import { relativeText } from "@novi/query";
import { locale, t } from "../../../i18n/index.ts";

/**
 * What each kind of audit event says, in a sentence of who did what to
 * whom, and its name in the kind filter. Every kind the server writes
 * (`AUDIT_ACTIONS`) has both; one this page does not know is shown by its
 * name. Names are text people typed, shown through core's
 * `withHiddenCharactersAs`, so a character that hides or reorders text is
 * seen where it is and cannot make one name pass for another.
 */

/** What stands for a character a name cannot hold. */
const HIDDEN_MARK = "�";

/** A name as the page writes it. */
export function shownName(name: string): string {
  return withHiddenCharactersAs(name, HIDDEN_MARK);
}

/** Who did it: their name, Novi for itself, or that they are gone. */
function who(event: ActivityEvent): string {
  if (event.actor === null) return t("Novi");
  return event.actor.name === null ? t("Someone no longer here") : shownName(event.actor.name);
}

/** What it was done to, by name, or `gone` when it is no longer there. */
function what(event: ActivityEvent, gone: () => string): string {
  const name = event.entity?.name;
  return name === null || name === undefined ? gone() : shownName(name);
}

/** The person it was about besides. */
function person(event: ActivityEvent): string {
  const name = event.person?.name;
  return name === null || name === undefined ? t("someone no longer here") : shownName(name);
}

/** The sign-in provider it names. */
function provider(event: ActivityEvent): string {
  const name = event.provider?.name;
  return name === null || name === undefined ? t("a deleted provider") : shownName(name);
}

/** Whether the person who did it is the one it was done to. */
const themselves = (event: ActivityEvent) =>
  event.actor !== null && event.entity !== null && event.actor.id === event.entity.id;

const number = (event: ActivityEvent, key: string): number => {
  const value = event.details[key];
  return typeof value === "number" ? value : 0;
};

/**
 * What became of a scheduled report, as it was recorded. A report that
 * reached everyone may be recorded as "Sent", alone or before a note, with
 * its counts beside it, which are said here in the word's place. Every other
 * result says its own counts, or has none to say.
 */
function deliveryResult(event: ActivityEvent): string {
  const { result, recipients: count, delivered: sent } = event.details;
  if (typeof result !== "string") return t("No result recorded");
  if (!/^Sent(?= |$)/.test(result)) return result;
  if (typeof count !== "number" || typeof sent !== "number" || count === 0) return result;
  return t("{sent} of {count} sent.", { sent, count }) + result.slice("Sent".length);
}

/**
 * What a person's answer to a session someone may have taken did to their
 * tokens: revoked them, or how many still let an agent in after (0 when
 * none were left, or an event from before the number was recorded).
 */
const tokens = (event: ActivityEvent): "revoked" | number =>
  number(event, "tokensRevoked") > 0 ? "revoked" : number(event, "tokensLeft");

/** How long a record is kept, as the settings say it; null keeps all of it. */
const keptFor = (days: unknown): string | null =>
  days === null
    ? t("everything")
    : typeof days === "number"
      ? t("{count} days", { count: days })
      : null;

/**
 * A setting by the name its page gives it, and how a value of it is
 * written (null for a value it cannot have); a setting of several parts
 * (a budget) is written a part at a time, each part by its name.
 */
type SettingWords =
  | { label: () => string; value: (value: unknown) => string | null }
  | { label: () => string; parts: Record<string, SettingWords> };

/** A whole number as the page writes it; null for anything else. */
const wholeNumber = (value: unknown): string | null =>
  typeof value === "number" && Number.isInteger(value)
    ? new Intl.NumberFormat(locale()).format(value)
    : null;

/** Days, as a token's lifetime is written. */
const days = (value: unknown): string | null =>
  typeof value === "number" && Number.isInteger(value) ? t("{count} days", { count: value }) : null;

/** Each instance setting, by the name the settings page gives it. */
const SETTINGS: Record<keyof InstanceSettings, SettingWords> = {
  baseMap: {
    label: () => t("Street map"),
    value: (map) =>
      map === null
        ? t("Off")
        : typeof map === "object" && "tiles" in map && typeof map.tiles === "string"
          ? shownName(map.tiles)
          : null,
  },
  siteName: {
    label: () => t("Site name"),
    value: (name) => (typeof name === "string" ? t("“{title}”", { title: shownName(name) }) : null),
  },
  reportTimeZone: {
    label: () => t("Time zone"),
    value: (zone) => (typeof zone === "string" ? shownName(zone.replaceAll("_", " ")) : null),
  },
  weekStart: {
    label: () => t("Weeks start on"),
    value: (day) =>
      typeof day === "number" && Number.isInteger(day) && day >= 0 && day <= 6
        ? // 4 January 1970 was a Sunday.
          new Intl.DateTimeFormat(locale(), { weekday: "long", timeZone: "UTC" }).format(
            new Date(Date.UTC(1970, 0, 4 + day)),
          )
        : null,
  },
  largeTableRows: {
    label: () => t("Rows of a large table"),
    value: (rows) => (rows === null ? t("no table is large") : wholeNumber(rows)),
  },
  largeTablePeriod: {
    label: () => t("A large table opens on"),
    value: (value) => {
      const period = largeTablePeriodSchema.safeParse(value).data;
      return period ? relativeText({ direction: "last", ...period, includeCurrent: true }) : null;
    },
  },
  runsKeptDays: { label: () => t("Runs kept"), value: keptFor },
  auditKeptDays: { label: () => t("Audit trail kept"), value: keptFor },
  trashKeptDays: { label: () => t("Trash kept"), value: keptFor },
};

/** A budget's parts, by the names the agents' page gives them. */
const BUDGET: Record<keyof AgentSettings["tokenBudget"], SettingWords> = {
  calls: { label: () => t("Tool calls"), value: wholeNumber },
  statements: { label: () => t("Queries"), value: wholeNumber },
  rows: { label: () => t("Rows"), value: wholeNumber },
  bytes: {
    label: () => t("Data returned"),
    value: (bytes) =>
      typeof bytes === "number" ? t("{size} MB", { size: bytes / 1_000_000 }) : null,
  },
  bytesRead: {
    label: () => t("Data read"),
    value: (bytes) =>
      bytes === null
        ? t("no limit")
        : typeof bytes === "number"
          ? t("{size} MB", { size: bytes / 1_000_000 })
          : null,
  },
};

/** Whether something is on, as the agents' page has a switch or a checkbox for it. */
const yesOrNo = (on: unknown): string | null =>
  typeof on === "boolean" ? (on ? t("yes") : t("no")) : null;

/** Each of the agents' settings, by the name the agents' page gives it. */
const AGENT_SETTINGS: Record<keyof AgentSettings, SettingWords> = {
  enabled: {
    label: () => t("Agents may connect"),
    value: yesOrNo,
  },
  results: {
    label: () => t("What agents may read"),
    value: (kind) =>
      kind === "metadata" ? t("Names and structure") : kind === "rows" ? t("Rows too") : null,
  },
  rowsPerCall: { label: () => t("Rows per answer"), value: wholeNumber },
  tokenBudget: { label: () => t("Each token, per day"), parts: BUDGET },
  personBudget: { label: () => t("Each person, per day"), parts: BUDGET },
  requestsPerMinute: {
    label: () => t("Requests a minute"),
    parts: {
      token: { label: () => t("Each token"), value: wholeNumber },
      person: { label: () => t("Each person"), value: wholeNumber },
    },
  },
  apps: {
    label: () => t("Apps that may connect"),
    parts: {
      documents: { label: () => t("Known by a web address"), value: yesOrNo },
      registration: { label: () => t("That register themselves"), value: yesOrNo },
    },
  },
  tokenDefaultDays: { label: () => t("Tokens last"), value: days },
  tokenMaxDays: { label: () => t("Tokens last at most"), value: days },
};

/**
 * What changing one setting from `from` to `to` said, under `label`:
 * one phrase, or one for each part changed; null for a value it cannot
 * have.
 */
function changeSaid(words: SettingWords, label: string, from: Json, to: Json): string[] | null {
  if ("value" in words) {
    const was = words.value(from);
    const is = words.value(to);
    if (was === null || is === null) return null;
    // Options of a service can change while its displayed address stays the same.
    if (was === is) return [t("{setting}: changed", { setting: label })];
    return [t("{setting}: {from} to {to}", { setting: label, from: was, to: is })];
  }
  const part = (value: Json, key: string): Json | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? value[key] : undefined;
  const said: string[] = [];
  for (const [key, inner] of Object.entries(words.parts)) {
    const was = part(from, key);
    const is = part(to, key);
    if (was === undefined || is === undefined) return null;
    if (JSON.stringify(was) === JSON.stringify(is)) continue;
    const phrases = changeSaid(
      inner,
      t("{setting}, {part}", { setting: label, part: inner.label() }),
      was,
      is,
    );
    if (phrases === null) return null;
    said.push(...phrases);
  }
  return said;
}

/**
 * What a change of a group of settings changed, a setting at a time
 * ("Audit trail kept: 730 days to 30 days"; a secret one only as
 * changed), each change read by `schema` and written by `words`; null for
 * an event that does not say, as one recorded before the values were.
 */
function settingsChanged<K extends string>(
  event: ActivityEvent,
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: { setting: K; from: Json; to: Json } | { setting: K; secret: true } }
      | { success: false };
  },
  words: Record<K, SettingWords>,
): string[] | null {
  const changed = event.details.changed;
  if (!Array.isArray(changed) || changed.length === 0) return null;
  const said: string[] = [];
  for (const recorded of changed) {
    const change = schema.safeParse(recorded);
    if (!change.success) return null;
    const setting = words[change.data.setting];
    if ("secret" in change.data) {
      said.push(t("{setting}: changed", { setting: setting.label() }));
      continue;
    }
    const phrases = changeSaid(setting, setting.label(), change.data.from, change.data.to);
    if (phrases === null) return null;
    said.push(...phrases);
  }
  return said;
}

const someone = () => t("someone no longer here");
const question = (e: ActivityEvent) => what(e, () => t("a deleted question"));
const dashboard = (e: ActivityEvent) => what(e, () => t("a deleted dashboard"));
const collection = (e: ActivityEvent) => what(e, () => t("a deleted collection"));
const source = (e: ActivityEvent) => what(e, () => t("a deleted data source"));
const group = (e: ActivityEvent) => what(e, () => t("a deleted group"));
const signInProvider = (e: ActivityEvent) => what(e, () => t("a deleted provider"));
const token = (e: ActivityEvent) => what(e, () => t("a deleted token"));
const app = (e: ActivityEvent) => what(e, () => t("an app that was removed"));
/** Whether a token's event is of one an app holds: it says where the app's person was sent back to. */
const ofApp = (e: ActivityEvent) => typeof e.details.sentTo === "string";
const user = (e: ActivityEvent) => what(e, someone);

/**
 * Something deleted for good, by `kind`: its name as it was, and the name
 * of what it went with, where it went as part of something else.
 */
function deletedForGood(event: ActivityEvent, kind: "collection" | "dashboard" | "question") {
  const said =
    kind === "collection"
      ? t("{who} deleted the collection {name} for good", {
          who: who(event),
          name: collection(event),
        })
      : kind === "dashboard"
        ? t("{who} deleted the dashboard {name} for good", {
            who: who(event),
            name: dashboard(event),
          })
        : t("{who} deleted the question {name} for good", {
            who: who(event),
            name: question(event),
          });
  const within = event.details.with;
  return typeof within === "string"
    ? t("{said}, with {name}", { said, name: shownName(within) })
    : said;
}

interface Kind {
  /** Its name in the kind filter. */
  label: () => string;
  sentence: (event: ActivityEvent) => string;
}

const KINDS: Record<AuditAction, Kind> = {
  "agent-app.create": {
    label: () => t("App registered"),
    sentence: (e) => t("{who} registered the app {name}", { who: who(e), name: app(e) }),
  },
  "agent-app.delete": {
    label: () => t("App removed"),
    sentence: (e) => t("{who} removed the app {name}", { who: who(e), name: app(e) }),
  },
  "agent.call": {
    label: () => t("Agent used a tool"),
    sentence: (e) => {
      // By its title; one no longer registered by its name.
      const title = e.agent?.toolTitle ?? null;
      const tool =
        title !== null ? t("“{title}”", { title }) : shownName(e.agent?.tool ?? t("a tool"));
      return e.details.outcome === "ok"
        ? t("{who}’s agent used {tool}", { who: who(e), tool })
        : t("{who}’s agent was refused {tool}", { who: who(e), tool });
    },
  },
  "agents.settings": {
    label: () => t("Agents’ settings changed"),
    sentence: (e) => {
      const changed = settingsChanged(e, agentSettingChangeSchema, AGENT_SETTINGS);
      return changed === null
        ? t("{who} changed the settings for agents", { who: who(e) })
        : t("{who} changed the settings for agents ({changes})", {
            who: who(e),
            changes: changed.join("; "),
          });
    },
  },
  "public-link.create": {
    label: () => t("Public link made"),
    sentence: (e) =>
      t("{who} made the public link “{label}”", {
        who: who(e),
        label:
          shownName(String(e.details.label ?? "")) +
          (e.details.reference ? ` · ${e.details.reference}` : ""),
      }),
  },
  "public-link.publish": {
    label: () => t("Changes published"),
    sentence: (e) =>
      t("{who} published changes to the public link “{label}”", {
        who: who(e),
        label:
          shownName(String(e.details.label ?? "")) +
          (e.details.reference ? ` · ${e.details.reference}` : ""),
      }),
  },
  "public-link.take-over": {
    label: () => t("Public link taken over"),
    sentence: (e) =>
      t("{who} took over the public link “{label}”", {
        who: who(e),
        label:
          shownName(String(e.details.label ?? "")) +
          (e.details.reference ? ` · ${e.details.reference}` : ""),
      }),
  },
  "public-link.stop": {
    label: () => t("Sharing stopped"),
    sentence: (e) =>
      t("{who} stopped sharing the public link “{label}”", {
        who: who(e),
        label:
          shownName(String(e.details.label ?? "")) +
          (e.details.reference ? ` · ${e.details.reference}` : ""),
      }),
  },
  "channel.update": {
    label: () => t("Delivery settings saved"),
    sentence: (e) => t("{who} tested and saved delivery settings", { who: who(e) }),
  },
  "subscription.create": {
    label: () => t("Subscription created"),
    sentence: (e) =>
      t("{who} created a subscription to {name}", {
        who: who(e),
        name: what(e, () => t("a removed item")),
      }),
  },
  "subscription.update": {
    label: () => t("Subscription changed"),
    sentence: (e) =>
      t("{who} changed a subscription to {name}", {
        who: who(e),
        name: what(e, () => t("a removed item")),
      }),
  },
  "subscription.pause": {
    label: () => t("Subscription paused"),
    sentence: (e) =>
      t("{who} paused a subscription to {name}", {
        who: who(e),
        name: what(e, () => t("a removed item")),
      }),
  },
  "subscription.stop": {
    label: () => t("Subscription stopped"),
    sentence: (e) =>
      t("{who} stopped a subscription to {name}", {
        who: who(e),
        name: what(e, () => t("a removed item")),
      }),
  },
  "subscription.leave": {
    label: () => t("Recipient left"),
    sentence: (e) =>
      t("{who} stopped receiving {name}", {
        who: who(e),
        name: what(e, () => t("a removed item")),
      }),
  },
  "subscription.send": {
    label: () => t("Scheduled delivery"),
    sentence: (e) =>
      t("{who} · {name} · {result}", {
        who: who(e),
        name: what(e, () => t("a removed item")),
        result: deliveryResult(e),
      }),
  },
  "public-link.settings": {
    label: () => t("Public link settings changed"),
    sentence: (e) => t("{who} changed the public link settings", { who: who(e) }),
  },
  "collection.create": {
    label: () => t("Collection made"),
    sentence: (e) => t("{who} made the collection {name}", { who: who(e), name: collection(e) }),
  },
  "collection.delete": {
    label: () => t("Collection deleted for good"),
    sentence: (e) => deletedForGood(e, "collection"),
  },
  "collection.move": {
    label: () => t("Collection moved"),
    sentence: (e) => t("{who} moved the collection {name}", { who: who(e), name: collection(e) }),
  },
  "collection.restore": {
    label: () => t("Collection restored"),
    sentence: (e) =>
      t("{who} restored the collection {name} from the trash", {
        who: who(e),
        name: collection(e),
      }),
  },
  "collection.trash": {
    label: () => t("Collection moved to the trash"),
    sentence: (e) =>
      t("{who} moved the collection {name} to the trash", { who: who(e), name: collection(e) }),
  },
  "collection.update": {
    label: () => t("Collection changed"),
    sentence: (e) => t("{who} changed the collection {name}", { who: who(e), name: collection(e) }),
  },
  "dashboard.create": {
    label: () => t("Dashboard made"),
    sentence: (e) => t("{who} made the dashboard {name}", { who: who(e), name: dashboard(e) }),
  },
  "dashboard.delete": {
    label: () => t("Dashboard deleted for good"),
    sentence: (e) => deletedForGood(e, "dashboard"),
  },
  "dashboard.move": {
    label: () => t("Dashboard moved"),
    sentence: (e) => t("{who} moved the dashboard {name}", { who: who(e), name: dashboard(e) }),
  },
  "dashboard.restore": {
    label: () => t("Dashboard restored"),
    sentence: (e) =>
      t("{who} restored the dashboard {name} from the trash", { who: who(e), name: dashboard(e) }),
  },
  "dashboard.trash": {
    label: () => t("Dashboard moved to the trash"),
    sentence: (e) =>
      t("{who} moved the dashboard {name} to the trash", { who: who(e), name: dashboard(e) }),
  },
  "dashboard.update": {
    label: () => t("Dashboard changed"),
    sentence: (e) => t("{who} changed the dashboard {name}", { who: who(e), name: dashboard(e) }),
  },
  "datasource.copy.start-over": {
    label: () => t("Copy started over"),
    sentence: (e) => t("{who} started the copy of {name} over", { who: who(e), name: source(e) }),
  },
  "datasource.create": {
    label: () => t("Data source added"),
    sentence: (e) => t("{who} added the data source {name}", { who: who(e), name: source(e) }),
  },
  "datasource.delete": {
    label: () => t("Data source deleted"),
    sentence: (e) => t("{who} deleted the data source {name}", { who: who(e), name: source(e) }),
  },
  "datasource.sync": {
    label: () => t("Data source synced"),
    sentence: (e) => t("{who} synced {name}", { who: who(e), name: source(e) }),
  },
  "datasource.sync.stop": {
    label: () => t("Sync stopped"),
    sentence: (e) => t("{who} stopped the sync of {name}", { who: who(e), name: source(e) }),
  },
  "datasource.update": {
    label: () => t("Data source changed"),
    sentence: (e) => t("{who} changed the data source {name}", { who: who(e), name: source(e) }),
  },
  "field.update": {
    label: () => t("Field changed"),
    sentence: (e) =>
      t("{who} changed the field {name}", {
        who: who(e),
        name: what(e, () => t("a deleted field")),
      }),
  },
  "group.add-member": {
    label: () => t("Added to a group"),
    sentence: (e) =>
      e.details.reason === "recovery"
        ? t("The recovery command made {person} an administrator", { person: person(e) })
        : t("{who} added {person} to {group}", { who: who(e), person: person(e), group: group(e) }),
  },
  "group.create": {
    label: () => t("Group made"),
    sentence: (e) => t("{who} made the group {name}", { who: who(e), name: group(e) }),
  },
  "group.delete": {
    label: () => t("Group deleted"),
    sentence: (e) => t("{who} deleted the group {name}", { who: who(e), name: group(e) }),
  },
  "group.remove-member": {
    label: () => t("Taken out of a group"),
    sentence: (e) =>
      t("{who} took {person} out of {group}", { who: who(e), person: person(e), group: group(e) }),
  },
  "group.update": {
    label: () => t("Group changed"),
    sentence: (e) => t("{who} changed the group {name}", { who: who(e), name: group(e) }),
  },
  "identity.disconnect": {
    label: () => t("Disconnected from a provider"),
    sentence: (e) =>
      t("{who} disconnected {name} from {provider}", {
        who: who(e),
        name: user(e),
        provider: provider(e),
      }),
  },
  "identity.join": {
    label: () => t("Joined through a provider"),
    sentence: (e) =>
      t("{name} signed in through {provider} for the first time, joining their account", {
        name: user(e),
        provider: provider(e),
      }),
  },
  "instance.setup": {
    label: () => t("Novi set up"),
    sentence: (e) => t("{who} set Novi up", { who: who(e) }),
  },
  "permissions.replace-content": {
    label: () => t("Collection permissions changed"),
    sentence: (e) => t("{who} changed the permissions on collections", { who: who(e) }),
  },
  "permissions.replace-data": {
    label: () => t("Data permissions changed"),
    sentence: (e) => t("{who} changed the permissions on {name}", { who: who(e), name: source(e) }),
  },
  "question.create": {
    label: () => t("Question made"),
    sentence: (e) => t("{who} made the question {name}", { who: who(e), name: question(e) }),
  },
  "question.delete": {
    label: () => t("Question deleted for good"),
    sentence: (e) => deletedForGood(e, "question"),
  },
  "question.move": {
    label: () => t("Question moved"),
    sentence: (e) => t("{who} moved the question {name}", { who: who(e), name: question(e) }),
  },
  "question.restore": {
    label: () => t("Question restored"),
    sentence: (e) =>
      t("{who} restored the question {name} from the trash", { who: who(e), name: question(e) }),
  },
  "question.trash": {
    label: () => t("Question moved to the trash"),
    sentence: (e) =>
      t("{who} moved the question {name} to the trash", { who: who(e), name: question(e) }),
  },
  "question.update": {
    label: () => t("Question changed"),
    sentence: (e) => t("{who} changed the question {name}", { who: who(e), name: question(e) }),
  },
  "session.oldest-ended": {
    label: () => t("Oldest session ended"),
    sentence: (e) =>
      t("{name} signed in once more than the sessions one person may hold, ending their oldest", {
        name: user(e),
      }),
  },
  "session.sign-in": {
    label: () => t("Signed in"),
    sentence: (e) =>
      e.provider === null
        ? t("{name} signed in", { name: user(e) })
        : t("{name} signed in through {provider}", { name: user(e), provider: provider(e) }),
  },
  "session.sign-out": {
    label: () => t("Signed out"),
    sentence: (e) => t("{name} signed out", { name: user(e) }),
  },
  "settings.update": {
    label: () => t("Settings changed"),
    sentence: (e) => {
      const changed = settingsChanged(e, settingChangeSchema, SETTINGS);
      return changed === null
        ? t("{who} changed the settings", { who: who(e) })
        : t("{who} changed the settings ({changes})", { who: who(e), changes: changed.join("; ") });
    },
  },
  "sign-in-provider.create": {
    label: () => t("Sign-in provider added"),
    sentence: (e) =>
      t("{who} added the sign-in provider {name}", { who: who(e), name: signInProvider(e) }),
  },
  "sign-in-provider.delete": {
    label: () => t("Sign-in provider deleted"),
    sentence: (e) =>
      t("{who} deleted the sign-in provider {name}", { who: who(e), name: signInProvider(e) }),
  },
  "sign-in-provider.disable": {
    label: () => t("Sign-in provider turned off"),
    sentence: (e) => t("{who} turned {name} off", { who: who(e), name: signInProvider(e) }),
  },
  "sign-in-provider.enable": {
    label: () => t("Sign-in provider turned on"),
    sentence: (e) => t("{who} turned {name} on", { who: who(e), name: signInProvider(e) }),
  },
  "sign-in-provider.try": {
    label: () => t("Sign-in provider tried"),
    sentence: (e) =>
      t("{who} tried signing in through {name}", { who: who(e), name: signInProvider(e) }),
  },
  "sign-in-provider.update": {
    label: () => t("Sign-in provider changed"),
    sentence: (e) =>
      t("{who} changed the sign-in provider {name}", { who: who(e), name: signInProvider(e) }),
  },
  "sign-in.require": {
    label: () => t("Single sign-on required"),
    sentence: (e) => t("{who} required single sign-on", { who: who(e) }),
  },
  "sign-in.stop-requiring": {
    label: () => t("Single sign-on no longer required"),
    sentence: (e) => t("{who} stopped requiring single sign-on", { who: who(e) }),
  },
  "table.update": {
    label: () => t("Table changed"),
    sentence: (e) =>
      t("{who} changed the table {name}", {
        who: who(e),
        name: what(e, () => t("a deleted table")),
      }),
  },
  "token.create": {
    label: () => t("Token made"),
    sentence: (e) =>
      ofApp(e)
        ? t("{who} connected the app {name}, at {host}", {
            who: who(e),
            name: token(e),
            host: shownName(String(e.details.sentTo)),
          })
        : t("{who} made the token {name}", { who: who(e), name: token(e) }),
  },
  "token.revoke": {
    label: () => t("Token revoked"),
    sentence: (e) => {
      if (e.details.reused !== undefined) {
        return t(
          "{who} disconnected {person}’s app {name}: something it was given was used twice",
          {
            who: who(e),
            person: person(e),
            name: token(e),
          },
        );
      }
      const own = e.person === null || e.person.id === e.actor?.id;
      if (e.details.ended === "replaced") {
        return t("{who} allowed the app {name} again, which ended the connection it had", {
          who: who(e),
          name: token(e),
        });
      }
      if (ofApp(e)) {
        return own
          ? t("{who} disconnected the app {name}", { who: who(e), name: token(e) })
          : t("{who} disconnected {person}’s app {name}", {
              who: who(e),
              person: person(e),
              name: token(e),
            });
      }
      return own
        ? t("{who} revoked the token {name}", { who: who(e), name: token(e) })
        : t("{who} revoked {person}’s token {name}", {
            who: who(e),
            person: person(e),
            name: token(e),
          });
    },
  },
  "user.accept-invitation": {
    label: () => t("Invitation accepted"),
    sentence: (e) => t("{name} accepted their invitation", { name: user(e) }),
  },
  "user.admit": {
    label: () => t("Came in through a provider"),
    sentence: (e) =>
      t("{name} came in through {provider}, which made their account", {
        name: user(e),
        provider: provider(e),
      }),
  },
  "user.change-password": {
    label: () => t("Password changed"),
    sentence: (e) => {
      const done = tokens(e);
      if (done === "revoked") {
        return t("{name} changed their password and revoked their tokens", { name: user(e) });
      }
      return done > 0
        ? t("{name} changed their password and kept {count} tokens", {
            name: user(e),
            count: done,
          })
        : t("{name} changed their password", { name: user(e) });
    },
  },
  "user.deactivate": {
    label: () => t("Deactivated"),
    sentence: (e) => t("{who} deactivated {name}", { who: who(e), name: user(e) }),
  },
  "user.invite": {
    label: () => t("Invited"),
    sentence: (e) => t("{who} invited {name}", { who: who(e), name: user(e) }),
  },
  "user.password-reset-link": {
    label: () => t("Password reset link made"),
    sentence: (e) =>
      t("{who} made a password reset link for {name}", { who: who(e), name: user(e) }),
  },
  "user.provider-attributes": {
    label: () => t("Attributes given by a provider"),
    sentence: (e) =>
      t("{provider} changed {name}’s attributes", { provider: provider(e), name: user(e) }),
  },
  "user.provider-groups": {
    label: () => t("Groups given by a provider"),
    sentence: (e) =>
      t("{provider} changed {name}’s groups", { provider: provider(e), name: user(e) }),
  },
  "user.reactivate": {
    label: () => t("Reactivated"),
    sentence: (e) => t("{who} reactivated {name}", { who: who(e), name: user(e) }),
  },
  "user.recover": {
    label: () => t("Recovered"),
    sentence: (e) => {
      const done = tokens(e);
      if (done === "revoked") {
        return t("{name} set a password with a recovery link and revoked their tokens", {
          name: user(e),
        });
      }
      return done > 0
        ? t("{name} set a password with a recovery link and kept {count} tokens", {
            name: user(e),
            count: done,
          })
        : t("{name} set a password with a recovery link", { name: user(e) });
    },
  },
  "user.recovery-link": {
    label: () => t("Recovery link made"),
    sentence: (e) =>
      e.details.madeAdministrator === true
        ? t("The recovery command made a link for {name}, and made them an administrator", {
            name: user(e),
          })
        : t("The recovery command made a link for {name}", { name: user(e) }),
  },
  "user.remove": {
    // Nothing kept says who it was: the event names no one.
    label: () => t("Person removed for good"),
    sentence: (e) =>
      e.details.items === "moved"
        ? t("{who} removed a person for good and moved their own items", { who: who(e) })
        : t("{who} removed a person for good", { who: who(e) }),
  },
  "user.reset-password": {
    label: () => t("Password reset"),
    sentence: (e) => {
      const done = tokens(e);
      if (done === "revoked") {
        return t("{name} set a new password with a reset link and revoked their tokens", {
          name: user(e),
        });
      }
      return done > 0
        ? t("{name} set a new password with a reset link and kept {count} tokens", {
            name: user(e),
            count: done,
          })
        : t("{name} set a new password with a reset link", { name: user(e) });
    },
  },
  "user.sign-in-limited": {
    label: () => t("Sign-ins paused"),
    sentence: (e) => {
      const address = e.details.address;
      return typeof address === "string"
        ? t(
            "Sign-ins to {name} were paused after too many wrong passwords, the last from {address}",
            {
              name: user(e),
              address,
            },
          )
        : t("Sign-ins to {name} were paused after too many wrong passwords", { name: user(e) });
    },
  },
  "user.sign-out-everywhere": {
    label: () => t("Signed out everywhere"),
    sentence: (e) => {
      if (!themselves(e))
        return t("{who} signed {name} out everywhere", { who: who(e), name: user(e) });
      const done = tokens(e);
      if (done === "revoked") {
        return t("{name} signed out everywhere and revoked their tokens", { name: user(e) });
      }
      return done > 0
        ? t("{name} signed out everywhere and kept {count} tokens", {
            name: user(e),
            count: done,
          })
        : t("{name} signed out everywhere", { name: user(e) });
    },
  },
  "user.update": {
    label: () => t("Person changed"),
    sentence: (e) =>
      themselves(e)
        ? t("{name} changed their own details", { name: user(e) })
        : t("{who} changed {name}", { who: who(e), name: user(e) }),
  },
  "user.verify-email": {
    label: () => t("Address verified by a provider"),
    sentence: (e) =>
      t("{provider} vouched for {name}’s address", { provider: provider(e), name: user(e) }),
  },
};

/** Whether the page has words for a kind. */
export function isKnownKind(action: string): action is AuditAction {
  return Object.hasOwn(KINDS, action);
}

/** What an event says; a kind the page does not know, by its name. */
export function sentenceOf(event: ActivityEvent): string {
  return isKnownKind(event.action) ? KINDS[event.action].sentence(event) : event.action;
}

/** A kind's name in the kind filter. */
export function kindLabel(action: AuditAction): string {
  return KINDS[action].label();
}
