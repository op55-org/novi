import "./people.css";
import {
  ADMIN_GROUP_ID,
  type GroupDetail,
  isNoviError,
  type UserDetail,
  userRoutes,
} from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker, useParams } from "@tanstack/react-router";
import { Ellipsis, Plus, X } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { call, useMe } from "../../../api/index.ts";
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
import {
  type AttributeRow,
  attributeErrors,
  attributeRows,
  attributesOf,
  emptyAttributeRow,
  sameAttributes,
} from "./attributes.ts";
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

/** One person: what is known of them in the title row, their details as a form, and what can be done to them. */
export function PersonPage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const person = useQuery(personQuery(id));
  const groups = useQuery(groupsQuery());
  const [version, setVersion] = useState(0);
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
  } else if (person.isError || groups.isError) {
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
        <PersonForm
          key={`${person.data.id}:${version}`}
          person={person.data}
          groups={groups.data.groups}
          onSaved={() => setVersion((current) => current + 1)}
        />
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

interface PersonDraft {
  name: string;
  email: string;
  admin: boolean;
  /** The groups an administrator put them in, other than the built-in ones. */
  groups: string[];
  attributes: AttributeRow[];
}

function draftOf(person: UserDetail): PersonDraft {
  return {
    name: person.name,
    email: person.email,
    admin: membershipsOf(person).some(
      (membership) => membership.group.id === ADMIN_GROUP_ID && membership.byPerson,
    ),
    groups: membershipsOf(person)
      .filter((membership) => membership.byPerson && membership.group.id !== ADMIN_GROUP_ID)
      .map((membership) => membership.group.id),
    attributes: attributeRows(person.attributes),
  };
}

/** What saving would change, in the requests it takes. */
function changesOf(person: UserDetail, saved: PersonDraft, draft: PersonDraft) {
  const update: { name?: string; email?: string; attributes?: UserDetail["attributes"] } = {};
  if (draft.name.trim() !== person.name) update.name = draft.name.trim();
  if (draft.email.trim().toLowerCase() !== person.email) update.email = draft.email.trim();
  const attributes = attributesOf(draft.attributes);
  if (!sameAttributes(attributes, person.attributes)) update.attributes = attributes;
  const add = draft.groups.filter((id) => !saved.groups.includes(id));
  const remove = saved.groups.filter((id) => !draft.groups.includes(id));
  if (draft.admin && !saved.admin) add.push(ADMIN_GROUP_ID);
  if (!draft.admin && saved.admin) remove.push(ADMIN_GROUP_ID);
  return { update, add, remove };
}

/**
 * A person's name, email, whether they administer Novi, their groups, and
 * their attributes, saved together. Being an administrator is offered
 * neither for oneself nor for the last administrator.
 */
function PersonForm({
  person,
  groups,
  onSaved,
}: {
  person: UserDetail;
  groups: readonly GroupDetail[];
  onSaved: () => void;
}) {
  const me = useMe();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [saved] = useState(() => draftOf(person));
  const [draft, setDraft] = useState(saved);
  const [tried, setTried] = useState(false);
  const justSaved = useRef(false);
  const change = (next: Partial<PersonDraft>) => setDraft((current) => ({ ...current, ...next }));

  const changes = changesOf(person, saved, draft);
  const dirty =
    Object.keys(changes.update).length > 0 || changes.add.length > 0 || changes.remove.length > 0;
  const rowErrors = attributeErrors(draft.attributes);
  const nameMissing = draft.name.trim() === "";
  const emailMissing = draft.email.trim() === "";

  const save = useMutation({
    mutationFn: async () => {
      if (Object.keys(changes.update).length > 0) {
        await call(userRoutes.update, { params: { id: person.id }, body: changes.update });
      }
      for (const groupId of changes.add) await addMembership(groupId, person.id);
      for (const groupId of changes.remove) await removeMembership(groupId, person.id);
    },
    onSuccess: async () => {
      justSaved.current = true;
      await invalidatePeople(queryClient);
      toast({ tone: "success", title: t("Saved") });
      onSaved();
    },
    onError: () => invalidatePeople(queryClient),
  });

  const server =
    isNoviError(save.error) && save.error.code === "invalid-request"
      ? serverFieldErrors(save.error.details, "body")
      : {};
  const emailTaken =
    isNoviError(save.error) && save.error.code === "conflict" && changes.update.email !== undefined
      ? save.error.message
      : undefined;
  const nameError = tried && nameMissing ? t("A name is needed.") : server.name;
  const emailError =
    tried && emailMissing ? t("An email address is needed.") : (server.email ?? emailTaken);
  const attributesError = server.attributes;
  const shownError =
    save.isError && !nameError && !emailError && !attributesError ? save.error : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (nameMissing || emailMissing || rowErrors.size > 0 || !dirty) return;
    save.mutate();
  };

  const blocker = useBlocker({
    shouldBlockFn: () => dirty && !justSaved.current && !save.isPending,
    enableBeforeUnload: () => dirty && !justSaved.current,
    withResolver: true,
  });

  const self = person.id === me.user.id;
  const lastAdmin = isAdministrator(person) && !person.canDeactivate;
  const givenAdmin = membershipsOf(person).some(
    (membership) =>
      membership.group.id === ADMIN_GROUP_ID && membership.byProvider && !membership.byPerson,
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
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>
          {t("Save changes")}
        </Button>
      </div>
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
