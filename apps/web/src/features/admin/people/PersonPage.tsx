import "./people.css";
import {
  ADMIN_GROUP_ID,
  type GroupDetail,
  isNoviError,
  type UserDetail,
  userRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useParams } from "@tanstack/react-router";
import { Ellipsis, Plus, X } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { call, useMe } from "../../../api/index.ts";
import { ConflictDialog, isAbort, useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
import { formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  ConfirmDialog,
  DialogError,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  Link,
  Loading,
  Menu,
  PageHeader,
  Skeleton,
  SkeletonText,
  Switch,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "./AdminScreen.tsx";
import { type AttributeRow, attributeErrors, emptyAttributeRow } from "./attributes.ts";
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
import { addMembership, isAdministrator, membershipsOf, removeMembership } from "./memberships.ts";
import { statusWords } from "./PeoplePage.tsx";
import { usePersonActions } from "./personActions.tsx";
import {
  changedBetween,
  changesOf,
  draftOf,
  hasChanges,
  type PersonChanges,
  type PersonDraft,
  rebaseDraft,
} from "./personDraft.ts";

/** One person: what is known of them in the title row, their details as a form, and what can be done to them. */
export function PersonPage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const person = useQuery(personQuery(id));
  const groups = useQuery(groupsQuery());
  const title = person.data?.name ?? t("Person");
  const crumbs = [
    <Link key="people" to="/admin/people" quiet>
      {t("People")}
    </Link>,
    title,
  ];

  let body: ReactNode;
  if (person.isPending || (person.data && groups.isPending)) {
    body = (
      <Loading label={t("Loading this person")}>
        <Skeleton width={240} height={28} />
        <div className="people-gap" />
        <SkeletonText lines={6} />
      </Loading>
    );
  } else if (person.data === undefined || groups.data === undefined) {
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
  } else if (person.data && groups.data) {
    body = (
      <>
        <PersonHeader person={person.data} />
        <PersonForm key={person.data.id} person={person.data} groups={groups.data.groups} />
      </>
    );
  }
  return (
    <AdminScreen area="people" title={title} crumbs={crumbs} width="narrow">
      {body}
    </AdminScreen>
  );
}

/** The person's name, what is known of them, and their actions. */
function PersonHeader({ person }: { person: UserDetail }) {
  const actions = usePersonActions({ includeLink: false });
  const status = statusOf(person);
  const facts = [
    isAdministrator(person) ? t("Administrator") : null,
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
          facts.length > 0 ? (
            <span className="people-facts">
              {facts.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
            </span>
          ) : undefined
        }
        actions={
          <>
            {person.active ? (
              <Button onClick={() => actions.open(person, "link")}>
                {linkActionLabel(linkKindFor(person))}
              </Button>
            ) : null}
            <Menu
              align="end"
              trigger={<IconButton variant="quiet" label={t("More")} icon={<Ellipsis />} />}
              entries={actions.entries(person)}
            />
          </>
        }
      />
      {actions.dialogs}
    </>
  );
}

/** Sends what a draft changes, one request at a time; nothing more once `signal` aborts. */
async function sendChanges(id: string, changes: PersonChanges, signal: AbortSignal) {
  if (Object.keys(changes.update).length > 0) {
    await call(userRoutes.update, { params: { id }, body: changes.update }, { signal });
  }
  for (const groupId of changes.add) {
    signal.throwIfAborted();
    await addMembership(groupId, id, signal);
  }
  for (const groupId of changes.remove) {
    signal.throwIfAborted();
    await removeMembership(groupId, id, signal);
  }
}

/**
 * A person's name, email, whether they administer Novi, their groups, and
 * their attributes, saved together. Being an administrator is offered
 * neither for oneself nor for the last administrator.
 *
 * The form keeps the read of the person it was started from while it holds
 * changes; without changes it follows newer reads. Saving first reads the
 * person again: when someone else changed them meanwhile, the person
 * chooses whose changes to keep. What is saved is what was sent; changes
 * made while it was on its way stay changes, and leaving ends what is not
 * sent yet.
 */
function PersonForm({ person, groups }: { person: UserDetail; groups: readonly GroupDetail[] }) {
  const me = useMe();
  const queryClient = useQueryClient();
  const toast = useToast();
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"save">();
  const saving = once.isPending("save");
  const [base, setBase] = useState(person);
  const [draft, setDraft] = useState(() => draftOf(person));
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [theirs, setTheirs] = useState<UserDetail | null>(null);
  const change = (next: Partial<PersonDraft>) => setDraft((current) => ({ ...current, ...next }));

  const changes = changesOf(base, draft);
  const dirty = hasChanges(changes);
  if (!dirty && !saving && person !== base) {
    setBase(person);
    setDraft((current) => rebaseDraft(base, current, person));
  }
  const rowErrors = attributeErrors(draft.attributes);
  const nameMissing = draft.name.trim() === "";
  const emailMissing = draft.email.trim() === "";

  /** Reads the person again, into the page's cache, and gives the cached copy. */
  const readPerson = async (signal: AbortSignal) => {
    const key = personQuery(person.id).queryKey;
    const read = await call(userRoutes.get, { params: { id: person.id } }, { signal });
    queryClient.setQueryData(key, read);
    return queryClient.getQueryData(key) ?? read;
  };
  /** Moves the draft from `from` onto a newer read, keeping what it changed. */
  const moveTo = (from: UserDetail, next: UserDetail) => {
    setBase(next);
    setDraft((current) => rebaseDraft(from, current, next));
  };

  const save = (from: UserDetail, sent: PersonDraft) =>
    once.run("save", async () => {
      setError(null);
      const signal = leaving();
      try {
        const now = await readPerson(signal);
        if (changedBetween(from, now)) {
          setTheirs(now);
          return;
        }
        await sendChanges(person.id, changesOf(from, sent), signal);
        moveTo(from, await readPerson(signal));
        toast({ tone: "success", title: t("Saved") });
      } catch (caught) {
        if (isAbort(caught)) return;
        setError(caught);
        // Part of it may have been saved: what was not stays a change.
        const after = await readPerson(signal).catch(() => null);
        if (after) moveTo(from, after);
      } finally {
        if (!signal.aborted) void invalidatePeople(queryClient);
      }
    });

  const server =
    isNoviError(error) && error.code === "invalid-request"
      ? serverFieldErrors(error.details, "body")
      : {};
  const emailTaken =
    isNoviError(error) && error.code === "conflict" && changes.update.email !== undefined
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
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.status === "blocked") blocker.reset();
        }}
        title={t("Leave without saving?")}
        description={t("Your changes to {name} will be lost.", { name: person.name })}
        confirmLabel={t("Leave")}
        tone="danger"
        onConfirm={async () => {
          if (blocker.status === "blocked") blocker.proceed();
        }}
      />
    </form>
  );
}

/** The values row policies read: a name and a value per row, several values with commas between them. */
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
                <TextField
                  aria-label={t("Value of {attribute}", { attribute: label })}
                  placeholder={t("Value")}
                  value={row.text}
                  onChange={(event) => update(row.key, { text: event.target.value })}
                  autoComplete="off"
                  invalid={rowError !== undefined && row.name.trim() !== ""}
                  aria-describedby={[rowError ? errorId : null, helpId].filter(Boolean).join(" ")}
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
          {t("Separate several values with commas.")}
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
