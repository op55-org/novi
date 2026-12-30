import {
  ADMIN_GROUP_ID,
  type Admission,
  type AttributeMapping,
  canSendPassword,
  DEFAULT_ADMISSION,
  DEFAULT_SESSION_HOURS,
  EVERYONE_GROUP_ID,
  type FormValue,
  type GroupMapping,
  type Me,
  type ProviderCheck,
  type ProviderImpact,
  type ProviderRefusal,
  type Registration,
  SETTINGS_UNUSABLE,
  type SignInProviderKind,
  signInProviderKindSchema,
  signInProviderRoutes,
  signInSettingsRoutes,
  type TrialAnswer,
} from "@novi/core";
import { type Answer, type Call, messageOf, ok, refuse, Wire } from "../../wire.ts";
import served from "../sign-in-kinds.json" with { type: "json" };
import { CERTIFICATE, NEXT_CERTIFICATE } from "./certificates.ts";

/**
 * Novi's sign-in administration in memory, answering as the server does:
 * every body is checked against the route's contract; a change names the
 * revision it read and one based on an older read is refused; a secret is
 * never sent back, kept when left out, and removed by null; a new
 * provider's address must be the one the kinds offered; the last provider
 * that is on is neither turned off nor deleted while single sign-on is
 * required, which only an administrator whose session began through a
 * provider that is on may turn on; turning one off or deleting it is
 * refused when it would leave no administrator who can sign in
 * (`strandsAdministrators`); what says whose its subjects are does not
 * change while anyone signs in through it; a stored secret is asked for
 * again where the settings that say where it goes change, saving and
 * checking alike; the password of an account Novi has at a provider is one
 * the provider could check, unless the settings say it has no account; a
 * kind this server cannot use (`cannotUse`), or settings it cannot
 * (`cannotUseWith`), make no way in, and are neither turned on nor tried;
 * such settings over ones people can sign in with are refused where
 * turning the provider off is, and otherwise until they are sent with the
 * word that they are meant; a trial completes once, for the administrator who
 * began it, and one that sends the browser nowhere is answered where it is
 * asked, never for a password that is missing. Only administrators get
 * answers. The kinds, their forms, what each registers, and which settings
 * identify people or say where secrets go are the server's own
 * (`sign-in-kinds.json`, written by `pnpm fixtures`); how a kind tidies its
 * settings (`TIDIES`) is written here as its `normalize` does it.
 */

export const ADMIN_ID = "01a24000-0000-7000-8000-000000000a01";
export const SALES_ID = "01a24000-0000-7000-8000-000000000b01";
const NOW = "2026-12-05T10:00:00.000Z";

/** The kinds as served, but for the address each is given, which depends on what is saved. */
const KINDS = served.map(({ identifies, resetOn, ...kind }) => ({
  ...signInProviderKindSchema.omit({ slug: true }).parse(kind),
  identifies,
  resetOn,
}));

const changedAmong = (keys: readonly string[], from: FormValue, to: FormValue) =>
  keys.filter((key) => JSON.stringify(from[key] ?? null) !== JSON.stringify(to[key] ?? null));

/** What `kind` registers at the address `slug`: as served, for the address a first provider is given. */
const registrationAt = (kind: { type: string; registration: Registration }, slug: string) =>
  kind.registration.map(({ label, value }) => ({
    label,
    value: value.replace(`/auth/${kind.type}/`, `/auth/${slug}/`),
  }));

/** A setting a kind refuses, in the server's shape: the field it names, and the words. */
interface Refused {
  field: string;
  message: string;
}

const textIn = (value: FormValue[string] | undefined): string =>
  typeof value === "string" ? value.trim() : "";

const pemOf = (base64: string) =>
  `-----BEGIN CERTIFICATE-----\n${(base64.match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----`;

const BLOCK = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

const base64In = (pem: string) => pem.replace(BLOCK, "$1").replace(/\s+/g, "");

/** The certificates there are, by their base64. Telling whether another is one is the server's to do. */
const KNOWN_CERTIFICATES = new Set([CERTIFICATE, NEXT_CERTIFICATE].map(base64In));

/**
 * A certificates field, read whole or refused as the server refuses it: PEM
 * blocks and nothing beside them, or one certificate's bare base64, each
 * one of the tests' own (`certificates.ts`) and no other. Kept as PEM, each
 * once.
 */
function tidyCertificates(text: string): string | Refused {
  const refused = (message: string): Refused => ({ field: "certificates", message });
  if (text.includes("PRIVATE KEY")) return refused("This holds a private key.");
  const blocks = [...text.matchAll(BLOCK)].map((match) => match[1] ?? "");
  if (blocks.length > 0 && text.replace(BLOCK, "").trim() !== "") {
    return refused("This holds more than whole certificates: one may be cut short.");
  }
  const found = (blocks.length > 0 ? blocks : [text]).map((one) => one.replace(/\s+/g, ""));
  if (!found.every((one) => KNOWN_CERTIFICATES.has(one)))
    return refused("This is not a certificate Novi can read.");
  return [...new Set(found)].map(pemOf).join("\n");
}

/** The one SAML provider there is to read: where its metadata is, and what that says. */
export const SAML_METADATA = {
  address: "https://login.example.com/metadata",
  document: '<EntityDescriptor entityID="https://login.example.com/saml">…</EntityDescriptor>',
  says: {
    signOnUrl: "https://login.example.com/sso",
    issuer: "https://login.example.com/saml",
    certificates: CERTIFICATE,
  },
};

/** SAML's settings: read from metadata or as entered, and kept as if entered. */
function tidySaml(settings: FormValue): { settings: FormValue } | Refused {
  let read: FormValue;
  if (settings.source === "address") {
    if (textIn(settings.metadataUrl) !== SAML_METADATA.address) {
      return {
        field: "metadataUrl",
        message: "login.example.com answered 404 at this address, not with metadata.",
      };
    }
    read = SAML_METADATA.says;
  } else if (settings.source === "document") {
    if (textIn(settings.metadata) !== SAML_METADATA.document) {
      return { field: "metadata", message: "This is not SAML metadata." };
    }
    read = SAML_METADATA.says;
  } else {
    const signOnUrl = textIn(settings.signOnUrl);
    if (!signOnUrl.startsWith("https://")) {
      return { field: "signOnUrl", message: "The sign-on address starts with https://." };
    }
    const issuer = textIn(settings.issuer);
    if (issuer === "") return { field: "issuer", message: "Enter the provider's entity ID." };
    const certificates = tidyCertificates(textIn(settings.certificates));
    if (typeof certificates !== "string") return certificates;
    read = { signOnUrl, issuer, certificates };
  }
  const names = ["emailAttribute", "nameAttribute", "subjectAttribute"]
    .map((key) => [key, textIn(settings[key])] as const)
    .filter(([, name]) => name !== "");
  return {
    settings: {
      source: "entered",
      ...read,
      ...Object.fromEntries(names),
      startsThere: settings.startsThere === true,
    },
  };
}

/** What each kind makes of the settings it is given, as its `normalize` does; as they are when absent. */
const TIDIES: Record<string, (settings: FormValue) => { settings: FormValue } | Refused> = {
  saml: tidySaml,
  oidc: (settings) =>
    typeof settings.issuer === "string" && settings.issuer.startsWith("https://")
      ? { settings }
      : { field: "issuer", message: "An issuer's address starts with https://." },
};

/** The settings as `type` keeps them, or the server's refusal of them. */
function tidy(type: string, settings: FormValue): { settings: FormValue } | { refused: Answer } {
  const tidied = TIDIES[type]?.(settings) ?? { settings };
  if ("settings" in tidied) return tidied;
  return {
    refused: refuse(400, "invalid-request", tidied.message, { field: tidied.field }),
  };
}

let counter = 0;
function newId(): string {
  counter++;
  return `01a24000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
}

export interface StoredProvider {
  id: string;
  type: string;
  name: string;
  slug: string;
  enabled: boolean;
  settings: FormValue;
  /** Whether each secret has a stored value. */
  secrets: Record<string, boolean>;
  admission: Admission;
  groupMappings: GroupMapping[];
  attributeMappings: AttributeMapping[];
  sessionHours: number;
  revision: number;
  /** How many people sign in through it. */
  people: number;
  /** What turning it off or deleting it does, as its impact says. */
  impact: Omit<ProviderImpact, "refused">;
  /** Which of turning it off and deleting it would leave no administrator who can sign in. */
  strandsAdministrators: { turnOff: boolean; delete: boolean };
}

/** What is saved of a provider that its new settings are judged against. */
type Stored = Pick<StoredProvider, "type" | "settings" | "secrets">;

/** The password of Novi's own account at a provider, by kind, and the setting that says there is none. */
const ACCOUNTS: Record<
  string,
  { password: string; without: readonly [string, FormValue[string]] }
> = {
  ldap: { password: "bindPassword", without: ["bindAs", "anonymous"] },
};

/** What a contract found wrong with a body. */
interface Issues {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}

/** Why each body is refused, in the server's shape: issues with paths under `body`. */
function invalid(error: Issues): Answer {
  return refuse(400, "invalid-request", "Some of what was sent is not valid.", {
    issues: error.issues.map((issue) => ({
      path: ["body", ...issue.path.map(String)].join("."),
      message: issue.message,
    })),
  });
}

export class FakeSignInNovi {
  isAdmin = true;
  providers = new Map<string, StoredProvider>();
  groups = [
    { id: EVERYONE_GROUP_ID, name: "Everyone", kind: "everyone" as const },
    { id: ADMIN_GROUP_ID, name: "Administrators", kind: "administrators" as const },
    { id: SALES_ID, name: "Sales", kind: "custom" as const },
  ];
  required = false;
  settingsRevision = 0;
  /** The provider the administrator's session began through; null for a password. */
  sessionThrough: string | null = null;
  /** People who could not sign in were single sign-on required. */
  stranded: { id: string; name: string; email: string }[] = [];
  /** What a check of settings finds. */
  check: (settings: FormValue) => ProviderCheck = () => ({ ok: true });
  /** What a trial's completion shows, for the response it is given. */
  trialAnswer: (response: string) => TrialAnswer = () => ({
    status: "failed",
    failure: "cancelled",
    problem: null,
  });
  /** What trying one that sends the browser nowhere shows, for the name and password typed. */
  tryHere: (typed: { name?: string | undefined; password?: string | undefined }) => TrialAnswer =
    () => ({ status: "failed", failure: "refused", problem: null });
  /** Why this server cannot use a kind, by its type, in the server's words. */
  cannotUse = new Map<string, string>();
  /** Why no one could sign in with a provider's settings here, in the server's words. */
  cannotUseWith: (settings: FormValue) => string | null = () => null;
  /** Trials begun, by the state the provider sends back: whose, and whether completed. */
  trials = new Map<string, { providerId: string; by: string; done: boolean }>();
  readonly wire = new Wire((call) => this.answer(call));
  readonly fetch = this.wire.fetch;

  get calls(): Call[] {
    return this.wire.calls;
  }

  callsTo(method: string, path: RegExp): Call[] {
    return this.wire.callsTo(method, path);
  }

  /** Adds a provider, turned off unless said otherwise. */
  addProvider(changes: Partial<StoredProvider> & { name: string }): StoredProvider {
    const provider: StoredProvider = {
      id: newId(),
      type: "oidc",
      slug: this.nextSlug(changes.type ?? "oidc"),
      enabled: false,
      settings: {
        issuer: "https://login.example.com",
        clientId: "novi",
        scopes: "openid email profile",
      },
      secrets: { clientSecret: true },
      admission: DEFAULT_ADMISSION,
      groupMappings: [],
      attributeMappings: [],
      sessionHours: DEFAULT_SESSION_HOURS,
      revision: 1,
      people: 0,
      impact: {
        signedOut: 0,
        endsYourSession: false,
        loseWayIn: 0,
        memberships: 0,
        groups: [],
        attributes: 0,
      },
      strandsAdministrators: { turnOff: false, delete: false },
      ...changes,
    };
    this.providers.set(provider.id, provider);
    return provider;
  }

  /** Another administrator's save, as the server takes it. */
  changeElsewhere(id: string, changes: Partial<StoredProvider>): void {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`No provider ${id}`);
    Object.assign(provider, changes);
    provider.revision++;
  }

  me(): Me {
    const through = this.sessionThrough ? this.providers.get(this.sessionThrough) : undefined;
    return {
      user: {
        id: ADMIN_ID,
        email: "ana@example.com",
        name: "Ana",
        attributes: {},
        personalCollectionId: "01a24000-0000-7000-8000-000000000c01",
        lastSignInAt: null,
      },
      groups: [],
      isAdmin: this.isAdmin,
      can: {
        manageDataSources: this.isAdmin,
        managePeople: this.isAdmin,
        managePermissions: this.isAdmin,
        manageSettings: this.isAdmin,
      },
      delivery: false,
      sessionExpiresAt: "2026-12-12T10:00:00.000Z",
      signIn: {
        canChangePassword: !this.required,
        password: !this.required,
        providers: through ? [this.own(through)] : [],
        sessionProvider: through ? this.own(through) : null,
      },
    };
  }

  private own(provider: StoredProvider) {
    const shape = this.kindOf(provider.type)?.shape ?? null;
    return { id: provider.id, name: provider.name, shape };
  }

  /** A trial of settings that are not the saved ones any more is refused, as the server refuses it. */
  private changedSinceRead({ name }: StoredProvider): Answer {
    return refuse(
      409,
      "conflict",
      `Someone changed ${name} since you opened it. Reload the page to see how it is now, then try it.`,
    );
  }

  private nextSlug(type: string): string {
    const taken = new Set([...this.providers.values()].map((provider) => provider.slug));
    if (!taken.has(type)) return type;
    for (let number = 2; ; number++) {
      if (!taken.has(`${type}-${number}`)) return `${type}-${number}`;
    }
  }

  private kinds(): SignInProviderKind[] {
    return KINDS.map((kind) => {
      const slug = this.nextSlug(kind.type);
      const { identifies: _identifies, resetOn: _resetOn, ...offered } = kind;
      return { ...offered, slug, registration: registrationAt(kind, slug) };
    });
  }

  private kindOf(type: string) {
    return KINDS.find((kind) => kind.type === type);
  }

  private secretKeys(type: string): string[] {
    const kind = this.kindOf(type);
    if (!kind) return [];
    return kind.form.sections
      .flatMap((section) => section.controls)
      .filter((control) => control.kind === "secret")
      .map((control) => control.key);
  }

  private summary(provider: StoredProvider) {
    return {
      id: provider.id,
      type: provider.type,
      typeName: this.kindOf(provider.type)?.displayName ?? provider.type,
      name: provider.name,
      enabled: provider.enabled,
      people: provider.people,
    };
  }

  private detail(provider: StoredProvider) {
    const kind = this.kindOf(provider.type);
    return {
      ...this.summary(provider),
      typeAvailable: kind !== undefined,
      slug: provider.slug,
      registration: kind ? registrationAt(kind, provider.slug) : [],
      settings: provider.settings,
      secrets: Object.fromEntries(
        Object.entries(provider.secrets).map(([key, set]) => [key, { set }]),
      ),
      admission: provider.admission,
      groupMappings: provider.groupMappings.map((mapping) => ({
        ...mapping,
        groupName: this.groups.find((group) => group.id === mapping.groupId)?.name ?? null,
      })),
      attributeMappings: provider.attributeMappings,
      sessionHours: provider.sessionHours,
      revision: provider.revision,
      createdAt: NOW,
      updatedAt: NOW,
    };
  }

  /** Why this server cannot use a provider of `type` with `settings`; null when it can. */
  private whyUnusable({ type, settings }: Pick<Stored, "type" | "settings">): string | null {
    return this.cannotUse.get(type) ?? this.cannotUseWith(settings);
  }

  private isWayIn(provider: StoredProvider): boolean {
    return provider.enabled && this.whyUnusable(provider) === null;
  }

  /** The providers people can sign in through: on, and ones this server can use. */
  private waysIn(): StoredProvider[] {
    return [...this.providers.values()].filter((provider) => this.isWayIn(provider));
  }

  private settingsAnswer() {
    const ways = this.waysIn();
    return {
      required: this.required,
      revision: this.settingsRevision,
      cannotRequire: this.required
        ? null
        : ways.length === 0
          ? ("no-provider" as const)
          : ways.some((provider) => provider.id === this.sessionThrough)
            ? null
            : ("not-through-provider" as const),
      stranded: { people: this.stranded.slice(0, 20), total: this.stranded.length },
    };
  }

  /** Splits a body's settings into what is kept and the secrets it sets or removes. */
  private takeSettings(provider: StoredProvider, settings: FormValue): Answer | null {
    const tidied = tidy(provider.type, settings);
    if ("refused" in tidied) return tidied.refused;
    const secrets = this.secretKeys(provider.type);
    const refused = this.secretsRefused(provider, settings);
    if (refused) return refused;
    const kept: Record<string, FormValue[string]> = {};
    for (const [key, value] of Object.entries(tidied.settings)) {
      if (secrets.includes(key)) {
        // Left out keeps it, text replaces it, null removes it.
        provider.secrets[key] = value !== null;
      } else {
        kept[key] = value;
      }
    }
    provider.secrets = this.secretsKept(provider, settings);
    provider.settings = kept;
    return null;
  }

  /** Whether settings say that Novi has no account at the provider. */
  private withoutAccount(type: string, settings: FormValue): boolean {
    const account = ACCOUNTS[type];
    return account !== undefined && settings[account.without[0]] === account.without[1];
  }

  /** The stored secrets that stand beside settings: an account's password goes with the account. */
  private secretsKept({ type, secrets }: Stored, settings: FormValue) {
    const account = ACCOUNTS[type];
    return account && this.withoutAccount(type, settings)
      ? { ...secrets, [account.password]: false }
      : secrets;
  }

  /** Why settings are refused for a secret, saving and checking alike, over what is stored. */
  private secretsRefused(stored: Stored, settings: FormValue): Answer | null {
    return this.accountRefused(stored, settings) ?? this.moved(stored, settings);
  }

  /** The refusal of an account whose password, given or stored, no provider could check. */
  private accountRefused({ type, secrets }: Stored, settings: FormValue): Answer | null {
    const account = ACCOUNTS[type];
    if (!account || this.withoutAccount(type, settings)) return null;
    const given = settings[account.password];
    const usable =
      given === undefined
        ? secrets[account.password] === true
        : typeof given === "string" && canSendPassword(given);
    if (usable) return null;
    return refuse(
      400,
      "invalid-request",
      "Enter the account's password. One that is blank, or shows nothing, a directory takes for no one. To find people without an account, choose No one (anonymous).",
      { field: account.password },
    );
  }

  /** The refusal of settings that would take a stored secret somewhere it was not entered for. */
  private moved(stored: Stored, settings: FormValue): Answer | null {
    const secrets = this.secretsKept(stored, settings);
    const left = this.secretKeys(stored.type).find(
      (key) => secrets[key] && settings[key] === undefined,
    );
    const changed = changedAmong(
      this.kindOf(stored.type)?.resetOn ?? [],
      stored.settings,
      settings,
    );
    if (left === undefined || changed.length === 0) return null;
    return refuse(400, "invalid-request", `Enter the ${left} again.`, { field: left });
  }

  private lastOnWhileRequired(provider: StoredProvider): boolean {
    const ways = this.waysIn();
    return this.required && ways.length === 1 && ways[0] === provider;
  }

  /** Why turning `provider` off, or deleting it, is refused now, as the server says. */
  private refusal(provider: StoredProvider, action: "turnOff" | "delete"): ProviderRefusal | null {
    if (action === "turnOff" && !provider.enabled) return null;
    if (this.lastOnWhileRequired(provider)) return "required";
    return provider.strandsAdministrators[action] ? "last-administrator" : null;
  }

  private refused(provider: StoredProvider, action: "turnOff" | "delete"): Answer | null {
    const why = this.refusal(provider, action);
    if (why === "required") {
      return refuse(
        409,
        "conflict",
        `Single sign-on is required and this is the only provider people can sign in through, so it cannot be ${action === "delete" ? "deleted" : "turned off"}. Stop requiring single sign-on first.`,
      );
    }
    if (why === "last-administrator") {
      return refuse(
        409,
        "conflict",
        `${action === "delete" ? "Deleting" : "Turning"} ${provider.name}${action === "delete" ? "" : " off"} would leave Novi with no administrator who can sign in. First make someone who signs in another way (with a password, or through another provider) an administrator.`,
      );
    }
    return null;
  }

  private answer({ method, path, body = {} }: Call): Answer {
    const route = `${method} ${path}`;
    if (route === "GET /api/v1/auth/status") {
      return ok({ setupRequired: false, signedIn: true, siteName: "Novi", methods: [] });
    }
    if (route === "GET /api/v1/me") return ok(this.me());
    if (!this.isAdmin) return refuse(403, "forbidden", "Only administrators can do this.");
    if (route === "GET /api/v1/groups") {
      return ok({
        groups: this.groups.map((group) => ({
          ...group,
          description: null,
          memberCount: 1,
          canEdit: group.kind === "custom",
          canDelete: group.kind === "custom",
          canManageMembers: group.kind !== "everyone",
          revision: 1,
        })),
      });
    }
    if (route === "GET /api/v1/sign-in-provider-kinds") return ok({ kinds: this.kinds() });
    if (route === "GET /api/v1/sign-in-providers") {
      return ok({
        providers: [...this.providers.values()]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((provider) => this.summary(provider)),
      });
    }
    if (route === "POST /api/v1/sign-in-providers/check") {
      const parsed = signInProviderRoutes.check.body?.safeParse(body);
      if (!parsed?.success) return invalid(parsed?.error ?? missing());
      const { type, saved, settings } = parsed.data;
      const from = saved ? this.providers.get(saved.id) : undefined;
      if (saved && !from) return refuse(404, "not-found", "There is no such sign-in provider.");
      if (from && from.revision !== saved?.revision) {
        return refuse(409, "conflict", `Someone changed ${from.name} while you were editing.`);
      }
      const tidied = tidy(type, settings);
      if ("refused" in tidied) return ok({ ok: false, problem: messageOf(tidied.refused) });
      // One not saved yet has nothing stored.
      const refused = this.secretsRefused(from ?? { type, settings: {}, secrets: {} }, settings);
      if (refused) return ok({ ok: false, problem: messageOf(refused) });
      const cannot = this.whyUnusable({ type, settings: tidied.settings });
      if (cannot) return ok({ ok: false, problem: cannot });
      return ok(this.check(settings));
    }
    if (route === "POST /api/v1/sign-in-providers") return this.create(body);
    if (route === "GET /api/v1/sign-in-settings") return ok(this.settingsAnswer());
    if (route === "PATCH /api/v1/sign-in-settings") return this.require(body);

    const match = /^\/api\/v1\/sign-in-providers\/([^/]+)(\/[a-z/]+)?$/.exec(path);
    if (match?.[1]) {
      const provider = this.providers.get(match[1]);
      if (!provider) return refuse(404, "not-found", "There is no such sign-in provider.");
      const rest = match[2];
      if (method === "GET" && rest === undefined) return ok(this.detail(provider));
      if (method === "PATCH" && rest === undefined) return this.update(provider, body);
      if (method === "PUT" && rest === "/enabled") return this.setEnabled(provider, body);
      if (method === "GET" && rest === "/impact") {
        return ok({
          ...provider.impact,
          refused: {
            turnOff: this.refusal(provider, "turnOff"),
            delete: this.refusal(provider, "delete"),
          },
        });
      }
      if (method === "DELETE" && rest === undefined) {
        const refused = this.refused(provider, "delete");
        if (refused) return refused;
        this.providers.delete(provider.id);
        return ok({ ok: true });
      }
      if (method === "POST" && rest === "/trial/here") {
        const parsed = signInProviderRoutes.tryHere.body?.safeParse(body);
        if (!parsed?.success) return invalid(parsed?.error ?? missing());
        if (parsed.data.revision !== provider.revision) return this.changedSinceRead(provider);
        const shape = this.kindOf(provider.type)?.shape;
        if (shape === "redirect") {
          return refuse(501, "unsupported", "This provider is tried by signing in at it.");
        }
        const cannot = this.whyUnusable(provider);
        if (cannot) return refuse(409, "conflict", cannot);
        if (shape === "credentials" && !canSendPassword(parsed.data.password ?? "")) {
          return refuse(400, "invalid-request", "Enter your password.");
        }
        return ok(this.tryHere(parsed.data));
      }
      if (method === "POST" && rest === "/trial") {
        if (this.kindOf(provider.type)?.shape !== "redirect") {
          return refuse(404, "not-found", "This way of signing in is not available.");
        }
        const parsed = signInProviderRoutes.startTrial.body?.safeParse(body);
        if (!parsed?.success) return invalid(parsed?.error ?? missing());
        if (parsed.data.revision !== provider.revision) return this.changedSinceRead(provider);
        const cannot = this.whyUnusable(provider);
        if (cannot) return refuse(409, "conflict", cannot);
        const state = `t${this.trials.size + 1}`;
        this.trials.set(state, { providerId: provider.id, by: ADMIN_ID, done: false });
        return ok({ redirectUrl: `https://login.example.com/authorize?state=${state}` });
      }
      if (method === "POST" && rest === "/trial/complete") {
        const parsed = signInProviderRoutes.completeTrial.body?.safeParse(body);
        if (!parsed?.success) return invalid(parsed?.error ?? missing());
        const state = new URLSearchParams(parsed.data.response).get("state") ?? "";
        const trial = this.trials.get(state);
        if (!trial || trial.done || trial.providerId !== provider.id || trial.by !== ADMIN_ID) {
          return refuse(
            404,
            "not-found",
            "This trial is over or was not yours. Try the provider again.",
          );
        }
        trial.done = true;
        return ok(this.trialAnswer(parsed.data.response));
      }
    }
    return refuse(404, "not-found", `The fake has no ${route}.`);
  }

  private create(body: Record<string, unknown>): Answer {
    const parsed = signInProviderRoutes.create.body?.safeParse(body);
    if (!parsed?.success) return invalid(parsed?.error ?? missing());
    const input = parsed.data;
    if (!this.kindOf(input.type)) {
      return refuse(400, "invalid-request", "This server has no such kind of provider.");
    }
    if ([...this.providers.values()].some((provider) => provider.slug === input.slug)) {
      return refuse(
        409,
        "conflict",
        "Another provider took this address since the page was loaded. Reload it to get a new one.",
      );
    }
    const provider = this.addProvider({
      name: input.name,
      type: input.type,
      slug: input.slug,
      secrets: {},
      admission: input.admission ?? DEFAULT_ADMISSION,
      groupMappings: input.groupMappings ?? [],
      attributeMappings: input.attributeMappings ?? [],
    });
    const refused = this.takeSettings(provider, input.settings);
    if (refused) {
      this.providers.delete(provider.id);
      return refused;
    }
    return ok(this.detail(provider));
  }

  private update(provider: StoredProvider, body: Record<string, unknown>): Answer {
    const parsed = signInProviderRoutes.update.body?.safeParse(body);
    if (!parsed?.success) return invalid(parsed?.error ?? missing());
    const input = parsed.data;
    if (input.revision !== provider.revision) {
      return refuse(
        409,
        "conflict",
        `Someone changed ${provider.name} while you were editing. Reload it and make your changes again.`,
      );
    }
    for (const mapping of input.groupMappings ?? []) {
      if (!this.groups.some((group) => group.id === mapping.groupId && group.kind !== "everyone")) {
        return refuse(400, "invalid-request", "One of the mapped groups does not exist.");
      }
    }
    // Checked first, then done whole, as one transaction is.
    const next = structuredClone(provider);
    if (input.settings !== undefined) {
      const tidied = tidy(provider.type, input.settings);
      if ("refused" in tidied) return tidied.refused;
      const identifying = this.kindOf(provider.type)?.identifies ?? [];
      const changed = changedAmong(identifying, provider.settings, tidied.settings);
      if (changed.length > 0 && provider.people > 0) {
        return refuse(
          409,
          "conflict",
          `People sign in through ${provider.name} as who its issuer says, so it does not change. To use another, add a new provider.`,
          { field: changed[0] ?? "settings" },
        );
      }
      // After it, as a secret entered again would not let that change through.
      const refused = this.takeSettings(next, input.settings);
      if (refused) return refused;
      const cannot = this.whyUnusable(next);
      if (cannot && this.isWayIn(provider)) {
        const ends = this.refused(provider, "turnOff");
        if (ends) return ends;
        if (input.evenIfUnusable !== true) {
          return refuse(
            409,
            "conflict",
            `No one could sign in through ${provider.name} with these settings. ${cannot}`,
            { reason: SETTINGS_UNUSABLE },
          );
        }
      }
    }
    if (input.sessionHours !== undefined) next.sessionHours = input.sessionHours;
    if (input.name !== undefined) next.name = input.name;
    if (input.admission !== undefined) next.admission = input.admission;
    if (input.groupMappings !== undefined) next.groupMappings = input.groupMappings;
    if (input.attributeMappings !== undefined) next.attributeMappings = input.attributeMappings;
    next.revision++;
    this.providers.set(provider.id, next);
    return ok(this.detail(next));
  }

  private setEnabled(provider: StoredProvider, body: Record<string, unknown>): Answer {
    const parsed = signInProviderRoutes.setEnabled.body?.safeParse(body);
    if (!parsed?.success) return invalid(parsed?.error ?? missing());
    if (!parsed.data.enabled) {
      const refused = this.refused(provider, "turnOff");
      if (refused) return refused;
      // Its sessions end with it.
      provider.impact = { ...provider.impact, signedOut: 0, endsYourSession: false };
    }
    const cannot = parsed.data.enabled ? this.whyUnusable(provider) : null;
    if (cannot) return refuse(409, "conflict", cannot);
    provider.enabled = parsed.data.enabled;
    return ok(this.detail(provider));
  }

  private require(body: Record<string, unknown>): Answer {
    const parsed = signInSettingsRoutes.update.body?.safeParse(body);
    if (!parsed?.success) return invalid(parsed?.error ?? missing());
    if (parsed.data.revision !== this.settingsRevision) {
      return refuse(409, "conflict", "Someone changed this setting since you read it.");
    }
    if (parsed.data.required && !this.required) {
      const why = this.settingsAnswer().cannotRequire;
      if (why === "no-provider") {
        return refuse(
          409,
          "conflict",
          "Turn on a provider people can sign in through before requiring single sign-on.",
        );
      }
      if (why === "not-through-provider") {
        return refuse(
          403,
          "forbidden",
          "Sign in through an enabled provider first, so you know it works, then require single sign-on.",
        );
      }
    }
    if (parsed.data.required !== this.required) {
      this.required = parsed.data.required;
      this.settingsRevision++;
    }
    return ok(this.settingsAnswer());
  }
}

function missing(): Issues {
  throw new Error("The route has no body schema.");
}
