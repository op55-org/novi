import "./people.css";
import {
  ADMIN_GROUP_ID,
  type AttributeValue,
  collectionRoutes,
  type GroupDetail,
  isNoviError,
  type UserDetail,
  userRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useNavigate, useParams } from "@tanstack/react-router";
import { Ellipsis, Plus, Unlink, X } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { allUnread, apiQuery, call, keptRead, useMe } from "../../../api/index.ts";
import { keepFieldChangesSince, mayMoveTo } from "../../../app/drafts.ts";
import {
  ConflictDialog,
  LeaveDialog,
  useFormSave,
  useLeaveSignal,
  useOneAtATime,
} from "../../../app/saving.tsx";
import { formatRelative } from "../../../i18n/format.ts";
import { locale, t } from "../../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  ConfirmDialog,
  DialogError,
  EmptyState,
  Entries,
  ErrorState,
  Field,
  IconButton,
  Link,
  Loading,
  Menu,
  type MenuEntry,
  PageHeader,
  Skeleton,
  SkeletonText,
  Switch,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "./AdminScreen.tsx";
import { type AttributeRow, attributeErrors, emptyAttributeRow, typedEntry } from "./attributes.ts";
import {
  groupsQuery,
  invalidatePeople,
  isForbidden,
  isNotFound,
  personQuery,
  statusOf,
} from "./data.ts";
import { GroupsField } from "./GroupsField.tsx";
import { linkActionLabel, linkKindFor } from "./links.tsx";
import { isAdministrator, membershipsOf } from "./memberships.ts";
import { statusWords } from "./PeoplePage.tsx";
import { usePersonActions } from "./personActions.tsx";
import { changesOf, draftOf, hasChanges, type PersonDraft, rebaseDraft } from "./personDraft.ts";

/** One person: what is known of them in the title row, their details as a form, and what can be done to them. */
export function PersonPage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const person = useQuery(personQuery(id));
  const groups = useQuery(groupsQuery());
  const kept = keptRead(person);
  const keptGroups = keptRead(groups);
  const title = person.data?.name ?? t("Person");
  const crumbs = [
    <Link key="people" to="/admin/people" quiet>
      {t("People")}
    </Link>,
    title,
  ];

  let body: ReactNode;
  if (kept.state === "pending" || (kept.state === "shown" && keptGroups.state === "pending")) {
    body = (
      <Loading label={t("Loading this person")}>
        <Skeleton width={240} height={28} />
        <div className="people-gap" />
        <SkeletonText lines={6} />
      </Loading>
    );
  } else if (kept.state === "lost" || keptGroups.state !== "shown") {
    const error = person.error ?? groups.error;
    body = isForbidden(error) ? (
      <EmptyState title={t("You don't have access to people")} headingLevel={1} />
    ) : isNotFound(person.error) ? (
      <EmptyState
        title={t("This person does not exist")}
        description={t("The link may be mistyped.")}
        action={
          <ButtonLink to="/admin/people" variant="primary">
            {t("See everyone")}
          </ButtonLink>
        }
        headingLevel={1}
      />
    ) : (
      <ErrorState
        title={t("Novi could not load this person")}
        error={error}
        onRetry={() => {
          void person.refetch();
          void groups.refetch();
        }}
        retrying={person.isRefetching || groups.isRefetching}
        headingLevel={1}
      />
    );
  } else {
    body = (
      <>
        <PersonHeader person={kept.data} />
        <PersonForm key={kept.data.id} person={kept.data} groups={keptGroups.data.groups} />
      </>
    );
  }
  return (
    <AdminScreen
      area="people"
      title={title}
      crumbs={crumbs}
      width="narrow"
      unread={allUnread(kept.unread, keptGroups.unread)}
    >
      {body}
    </AdminScreen>
  );
}

/**
 * The person's name, what is known of them, the way to their personal
 * collection for whoever the server lets open it (what someone who left
 * had made is there), and their actions.
 */
function PersonHeader({ person }: { person: UserDetail }) {
  const navigate = useNavigate();
  const actions = usePersonActions({
    includeLink: false,
    people: [person],
    // Changes to someone who is gone are not asked about.
    onRemoved: () => navigate({ to: "/admin/people", replace: true, ignoreBlocker: true }),
  });
  const disconnect = useDisconnect(person);
  const status = statusOf(person);
  const personal = useQuery(
    apiQuery(collectionRoutes.get, { params: { id: person.personalCollectionId } }),
  );
  const providers = person.identities.map((identity) => identity.providerName);
  const facts = [
    isAdministrator(person) ? t("Administrator") : null,
    providers.length > 0
      ? t("Signs in with {providers}", {
          providers: new Intl.ListFormat(locale(), { type: "conjunction" }).format(providers),
        })
      : null,
    person.emailVerified ? null : t("Address not verified"),
    status === "active" ? null : statusWords(person),
    person.lastSignInAt
      ? t("Signed in {when}", { when: formatRelative(person.lastSignInAt) })
      : status === "invited"
        ? null
        : t("Never signed in"),
  ].filter((fact): fact is string => fact !== null);
  return (
    <>
      <PageHeader
        title={person.name}
        description={
          facts.length > 0 || personal.isSuccess ? (
            <span className="people-facts">
              {facts.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
              {personal.isSuccess ? (
                <span>
                  <Link to="/collection/$id" params={{ id: personal.data.id }}>
                    {t("Personal collection")}
                  </Link>
                </span>
              ) : null}
            </span>
          ) : undefined
        }
        actions={
          <>
            {person.active && person.emailVerified ? (
              <Button onClick={() => actions.open(person, "link")}>
                {linkActionLabel(linkKindFor(person))}
              </Button>
            ) : null}
            <Menu
              align="end"
              trigger={<IconButton variant="quiet" label={t("More")} icon={<Ellipsis />} />}
              entries={[...actions.entries(person), ...disconnect.entries]}
            />
          </>
        }
      />
      {actions.dialogs}
      {disconnect.dialog}
    </>
  );
}

/**
 * What a new address asks for, before it is saved and after, until the
 * page is left: whoever can sign in does so again, and whoever cannot yet
 * needs a new invitation. Null where neither is open to them.
 */
function nextForAddress(person: UserDetail, saved: boolean): string | null {
  if (!person.active) return null;
  if (person.hasPassword || person.identities.length > 0)
    return saved
      ? t("Reports wait until {name} signs in again with this address.", { name: person.name })
      : null;
  return saved
    ? t("Choose New invitation link and share it with {name}.", { name: person.name })
    : t(
        "Saving a different address ends the invitation. After saving, choose New invitation link and share it with this person.",
      );
}

/**
 * Disconnecting a person from a provider they sign in through: their
 * identity there goes, with the groups and attributes it gave them and the
 * sessions begun through it, and their tokens are revoked. The server
 * refuses it when no administrator who can sign in would be left, and the
 * refusal shows in the dialog.
 */
function useDisconnect(person: UserDetail) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const leaving = useLeaveSignal();
  const once = useOneAtATime();
  // Kept after closing, so the dialog can close with its words and return focus.
  const [chosen, setChosen] = useState<{ providerId: string; providerName: string } | null>(null);
  const [open, setOpen] = useState(false);
  const entries: MenuEntry[] =
    person.identities.length === 0
      ? []
      : [
          { kind: "separator" },
          ...person.identities.map(
            (identity): MenuEntry => ({
              label: t("Disconnect from {provider}", { provider: identity.providerName }),
              icon: <Unlink />,
              danger: true,
              onSelect: () => {
                setChosen(identity);
                setOpen(true);
              },
            }),
          ),
        ];
  const dialog = chosen ? (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      tone="danger"
      title={t("Disconnect {name} from {provider}?", {
        name: person.name,
        provider: chosen.providerName,
      })}
      description={t(
        "They are signed out of sessions begun through {provider}, lose the groups and attributes it gave them, and their tokens are revoked. Their next sign-in through it is treated as their first.",
        { provider: chosen.providerName },
      )}
      confirmLabel={t("Disconnect")}
      onConfirm={() =>
        once.run(chosen.providerId, async () => {
          try {
            const answer = await call(
              userRoutes.disconnect,
              { params: { id: person.id, providerId: chosen.providerId } },
              { signal: leaving() },
            );
            queryClient.setQueryData(personQuery(person.id).queryKey, answer);
            toast({
              tone: "success",
              title: t("Disconnected {name} from {provider}", {
                name: person.name,
                provider: chosen.providerName,
              }),
            });
          } finally {
            await invalidatePeople(queryClient);
          }
        })
      }
    />
  ) : null;
  return { entries, dialog };
}

/**
 * A person's name, email, whether they administer Novi, their groups, and
 * their attributes, saved together in one request that succeeds or fails
 * whole. Being an administrator is offered neither for oneself nor for the
 * last administrator.
 *
 * The form keeps the read of the person it was started from while it holds
 * changes; without changes it follows newer reads. Saving names that read's
 * revision: when someone else changed the person since, the server refuses,
 * and the person chooses whose changes to keep. What is saved is what was
 * sent; changes made while it was on its way stay changes, and someone who
 * left meanwhile is told how it ended.
 */
function PersonForm({ person, groups }: { person: UserDetail; groups: readonly GroupDetail[] }) {
  const me = useMe();
  const queryClient = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const { run, saving, leave } = useFormSave();
  const [base, setBase] = useState(person);
  const [draft, setDraft] = useState(() => draftOf(person));
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [theirs, setTheirs] = useState<UserDetail | null>(null);
  // Whether the last save gave a new address, which reports wait to see used.
  const [readdressed, setReaddressed] = useState(false);
  const change = (next: Partial<PersonDraft>) => setDraft((current) => ({ ...current, ...next }));

  const changes = changesOf(base, draft);
  const given = new Map(
    Object.entries(base.providedAttributes).map(([name, from]) => [name, from.providerName]),
  );
  const rowErrors = attributeErrors(draft.attributes, given);
  // An attribute without a name or a value yet is an edit too, though it is not sent.
  const dirty = hasChanges(changes) || rowErrors.size > 0;
  if (!dirty && !saving && mayMoveTo(base, person)) {
    setBase(person);
    setDraft((current) => rebaseDraft(base, current, person));
  }
  const next =
    changes.email !== undefined || readdressed
      ? nextForAddress(base, changes.email === undefined)
      : null;
  const nameMissing = draft.name.trim() === "";
  const emailMissing = draft.email.trim() === "";

  const key = personQuery(person.id).queryKey;
  /** Puts an answer in the page's cache and gives the cached copy. */
  const cache = (read: UserDetail) => {
    queryClient.setQueryData(key, read);
    return queryClient.getQueryData(key) ?? read;
  };
  /** Moves the draft from `from` onto a newer read, keeping what it changed. */
  const moveTo = (from: UserDetail, next: UserDetail) => {
    setBase(next);
    setDraft((current) => rebaseDraft(from, current, next));
  };

  const open = () => void navigate({ to: "/admin/people/$id", params: { id: person.id } });
  const save = (from: UserDetail, sent: PersonDraft) => {
    setError(null);
    return run(
      () =>
        call(userRoutes.update, {
          params: { id: person.id },
          body: { revision: from.revision, ...changesOf(from, sent) },
        }),
      {
        take: (saved) => {
          // What was sent is saved; what changed since it was sent stays a change.
          const now = cache(saved);
          setBase(now);
          setDraft((current) => keepFieldChangesSince(sent, current, draftOf(now)));
          if (now.email !== from.email) setReaddressed(true);
          void invalidatePeople(queryClient);
        },
        saved: () => toast({ tone: "success", title: t("Saved") }),
        failed: async (caught, signal) => {
          void invalidatePeople(queryClient);
          // A conflict is someone else's save when the person is at a newer revision now;
          // otherwise it is about this change (an email in use, the last administrator).
          if (isNoviError(caught) && caught.code === "conflict") {
            const now = await call(userRoutes.get, { params: { id: person.id } }, { signal }).catch(
              () => null,
            );
            if (signal.aborted) return;
            if (now && now.revision !== from.revision) {
              setTheirs(cache(now));
              return;
            }
          }
          setError(caught);
        },
        left: {
          saved: (saved) => t("Saved {name}", { name: saved.name }),
          open,
          failed: t("Novi could not save {name}", { name: person.name }),
          back: open,
        },
      },
    );
  };

  const server =
    isNoviError(error) && error.code === "invalid-request"
      ? serverFieldErrors(error.details, "body")
      : {};
  const emailTaken =
    isNoviError(error) && error.code === "conflict" && changes.email !== undefined
      ? error.message
      : undefined;
  const nameError = tried && nameMissing ? t("A name is needed.") : server.name;
  const emailError =
    tried && emailMissing ? t("An email address is needed.") : (server.email ?? emailTaken);
  const attributesError = server.attributes;
  const shownError = error !== null && !nameError && !emailError && !attributesError ? error : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (nameMissing || emailMissing || rowErrors.size > 0 || !dirty) return;
    void save(base, draft);
  };

  const blocker = useBlocker({
    shouldBlockFn: () => dirty,
    enableBeforeUnload: () => dirty,
    withResolver: true,
  });

  const self = person.id === me.user.id;
  const lastAdmin = isAdministrator(person) && !person.canDeactivate;
  const givenAdmin = membershipsOf(person).some(
    (membership) => membership.group.id === ADMIN_GROUP_ID && membership.byProvider,
  );
  const offerAdmin = !self && !lastAdmin && !givenAdmin;

  return (
    <form className="people-form" onSubmit={submit} noValidate>
      <Field label={t("Name")} error={nameError}>
        <TextField
          value={draft.name}
          onChange={(event) => change({ name: event.target.value })}
          autoComplete="off"
          maxLength={255}
        />
      </Field>
      <Field label={t("Email")} error={emailError}>
        <TextField
          type="email"
          value={draft.email}
          onChange={(event) => change({ email: event.target.value })}
          autoComplete="off"
          spellCheck={false}
          maxLength={254}
        />
      </Field>
      {next ? <p role="status">{next}</p> : null}
      {offerAdmin ? (
        <Switch checked={draft.admin} onCheckedChange={(admin) => change({ admin })}>
          {t("Administrator")}
        </Switch>
      ) : null}
      <GroupsField
        groups={groups}
        chosen={draft.groups}
        given={membershipsOf(person).filter((membership) => membership.byProvider)}
        onChange={(chosen) => change({ groups: chosen })}
      />
      <AttributesField
        rows={draft.attributes}
        errors={tried ? rowErrors : new Map()}
        error={attributesError}
        onChange={(attributes) => change({ attributes })}
      />
      <GivenAttributes person={base} />
      <DialogError error={shownError} />
      <div className="people-form__actions">
        <Button type="submit" variant="primary" loading={saving} disabled={!dirty}>
          {t("Save changes")}
        </Button>
      </div>
      <ConflictDialog
        open={theirs !== null}
        title={t("Someone else changed {name}", { name: person.name })}
        onClose={() => setTheirs(null)}
        onTakeTheirs={() => {
          if (!theirs) return;
          setBase(theirs);
          setDraft(draftOf(theirs));
        }}
        onKeepMine={() => {
          if (theirs) moveTo(base, theirs);
        }}
      />
      <LeaveDialog
        blocker={blocker}
        sent={saving}
        unsaved={dirty}
        lost={t("Your changes to {name} will be lost.", { name: person.name })}
        onLeave={leave}
      />
    </form>
  );
}

/**
 * The values row policies read: a name per row, and each of its values an
 * entry of its own, shown with blanks at either end marked. Enter makes
 * what is typed an entry, to type another; what is typed counts as a value
 * without it.
 */
function AttributesField({
  rows,
  errors,
  error,
  onChange,
}: {
  rows: readonly AttributeRow[];
  errors: ReadonlyMap<string, string>;
  error?: string | undefined;
  onChange: (rows: AttributeRow[]) => void;
}) {
  const labelId = useId();
  const helpId = useId();
  const focusNew = useRef<string | null>(null);
  const update = (key: string, next: Partial<AttributeRow>) =>
    onChange(rows.map((row) => (row.key === key ? { ...row, ...next } : row)));
  return (
    <div className="ui-field people-attributes">
      <span className="ui-field__label" id={labelId}>
        {t("Attributes")}
      </span>
      {rows.length > 0 ? (
        <ul className="people-attributes__rows" aria-labelledby={labelId}>
          {rows.map((row, index) => {
            const rowError = errors.get(row.key);
            const errorId = `${row.key}-error`;
            const label = row.name.trim() || t("attribute {number}", { number: index + 1 });
            return (
              <li key={row.key} className="people-attributes__row">
                <TextField
                  aria-label={t("Name of {attribute}", { attribute: label })}
                  placeholder={t("Name")}
                  value={row.name}
                  onChange={(event) => update(row.key, { name: event.target.value })}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={128}
                  invalid={rowError !== undefined && row.name.trim() === ""}
                  aria-describedby={rowError ? errorId : undefined}
                  ref={(element) => {
                    if (element && focusNew.current === row.key) {
                      focusNew.current = null;
                      element.focus();
                    }
                  }}
                />
                <Entries
                  entries={row.entries}
                  typing={row.typing}
                  onTyping={(typing) => update(row.key, { typing })}
                  onAdd={() =>
                    update(row.key, {
                      entries: [...row.entries, typedEntry(row.typing)],
                      typing: "",
                    })
                  }
                  onRemove={(key) =>
                    update(row.key, { entries: row.entries.filter((each) => each.key !== key) })
                  }
                  listLabel={t("Values of {attribute}", { attribute: label })}
                  removeLabel={(value) =>
                    t("Remove {value} from {attribute}", { value, attribute: label })
                  }
                  field={{
                    "aria-label": t("Value of {attribute}", { attribute: label }),
                    placeholder: row.entries.length > 0 ? t("Another value") : t("Value"),
                    invalid: rowError !== undefined && row.name.trim() !== "",
                    "aria-describedby": [rowError ? errorId : null, helpId]
                      .filter(Boolean)
                      .join(" "),
                  }}
                />
                <IconButton
                  label={t("Remove {attribute}", { attribute: label })}
                  icon={<X />}
                  onClick={() => onChange(rows.filter((each) => each.key !== row.key))}
                />
                {rowError ? (
                  <p className="ui-field__error people-attributes__error" id={errorId}>
                    {rowError}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {rows.length > 0 ? (
        <p className="ui-field__help" id={helpId}>
          {t("Enter adds another value.")}
        </p>
      ) : null}
      <Button
        className="people-attributes__add"
        variant="quiet"
        size="compact"
        icon={<Plus />}
        onClick={() => {
          const row = emptyAttributeRow();
          focusNew.current = row.key;
          onChange([...rows, row]);
        }}
      >
        {t("Add an attribute")}
      </Button>
      {error ? <p className="ui-field__error">{error}</p> : null}
    </div>
  );
}

/**
 * The attributes a provider gives the person, by provider: shown as they
 * are, and changed only when the person signs in through it.
 */
function GivenAttributes({ person }: { person: UserDetail }) {
  const byProvider = new Map<string, { name: string; attributes: [string, AttributeValue][] }>();
  for (const [name, from] of Object.entries(person.providedAttributes)) {
    const value = person.attributes[name];
    if (value === undefined) continue;
    const entry = byProvider.get(from.providerId) ?? { name: from.providerName, attributes: [] };
    entry.attributes.push([name, value]);
    byProvider.set(from.providerId, entry);
  }
  if (byProvider.size === 0) return null;
  return (
    <>
      {[...byProvider].map(([id, provider]) => (
        <div key={id} className="ui-field">
          <span className="ui-field__label">
            {t("Attributes from {provider}", { provider: provider.name })}
          </span>
          <dl className="people-given">
            {provider.attributes
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, value]) => (
                <div key={name} className="people-given__row">
                  <dt>{name}</dt>
                  <dd>
                    {(Array.isArray(value) ? value : [value]).map((one, index) => (
                      // Values may repeat; their place is what tells them apart.
                      <span key={index} className="people-given__value">
                        {String(one)}
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
          </dl>
        </div>
      ))}
    </>
  );
}
