import "./people.css";
import { isNoviError, type OneTimeLink, type UserDetail, userRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, UserPlus, X } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { isAbort, useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
import { formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  Link,
  Loading,
  LoadMore,
  NoAccess,
  PageHeader,
  Skeleton,
  serverFieldErrors,
  Table,
  type TableColumn,
  TextField,
} from "../../../ui/index.ts";
import { AdminScreen } from "./AdminScreen.tsx";
import { groupsQuery, invalidatePeople, isForbidden, statusOf, usePeople } from "./data.ts";
import { GroupsField } from "./GroupsField.tsx";
import { LinkView } from "./links.tsx";
import { membershipsOf } from "./memberships.ts";
import { usePersonActions } from "./personActions.tsx";

/** The words for whether a person can sign in. */
export function statusWords(user: UserDetail): string {
  switch (statusOf(user)) {
    case "deactivated":
      return t("Deactivated");
    case "invited":
      return t("Invited");
    default:
      return t("Active");
  }
}

/** Everyone, searchable, a part at a time; inviting someone; and each person's actions. */
export function PeoplePage() {
  const [search, setSearch] = useState("");
  const list = usePeople(search);
  const [inviting, setInviting] = useState(false);
  const invite = (
    <Button variant="primary" icon={<UserPlus />} onClick={() => setInviting(true)}>
      {t("Invite someone")}
    </Button>
  );
  const forbidden = isForbidden(list.firstError) && list.total === undefined;
  return (
    <AdminScreen area="people" title={t("People")} crumbs={[t("People")]}>
      <PageHeader title={t("People")} actions={forbidden ? undefined : invite} />
      {forbidden ? (
        <NoAccess what={t("people")} />
      ) : (
        <div className="people-page">
          <SearchField
            value={search}
            onChange={setSearch}
            label={t("Search people")}
            count={
              list.total === undefined
                ? undefined
                : search.trim() === ""
                  ? t("{count} people", { count: list.total })
                  : t("{count} matches", { count: list.total })
            }
          />
          {list.isPending ? (
            <ListSkeleton label={t("Loading people")} />
          ) : list.firstError && list.total === undefined ? (
            <ErrorState
              title={t("Novi could not load the people")}
              error={list.firstError}
              onRetry={list.refetch}
              retrying={list.refetching}
            />
          ) : list.items.length === 0 ? (
            <EmptyState
              title={t("No one matches “{search}”", { search: search.trim() })}
              action={<Button onClick={() => setSearch("")}>{t("Clear the search")}</Button>}
              size="compact"
            />
          ) : (
            <>
              <PeopleTable people={list.items} />
              <LoadMore
                boundary={list.boundary}
                status={
                  list.total === undefined
                    ? undefined
                    : t("Showing {count} of {total}", {
                        count: list.items.length,
                        total: list.total,
                      })
                }
              />
            </>
          )}
        </div>
      )}
      <InviteDialog open={inviting} onOpenChange={setInviting} />
    </AdminScreen>
  );
}

/** A search box with a way to clear it, and how many it finds. */
export function SearchField({
  value,
  onChange,
  label,
  count,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  count?: string | undefined;
}) {
  return (
    <div className="people-search">
      <TextField
        type="search"
        icon={<Search />}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={label}
        placeholder={label}
        end={
          value ? (
            <IconButton
              size="compact"
              variant="quiet"
              label={t("Clear the search")}
              icon={<X />}
              onClick={() => onChange("")}
            />
          ) : undefined
        }
      />
      {count ? (
        <p className="people-search__count" aria-live="polite">
          {count}
        </p>
      ) : null}
    </div>
  );
}

/** Rows standing in for a list while it loads. */
export function ListSkeleton({ label }: { label: string }) {
  return (
    <Loading label={label}>
      <div className="app-list-skeleton">
        {Array.from({ length: 5 }, (_, index) => (
          <div key={index}>
            <Skeleton width={180} />
            <Skeleton width={120} />
          </div>
        ))}
      </div>
    </Loading>
  );
}

function PeopleTable({ people }: { people: UserDetail[] }) {
  // Removed for good here, while the list that lacks them is on its way.
  const [gone, setGone] = useState<readonly string[]>([]);
  const actions = usePersonActions({
    people,
    onRemoved: async (person) => setGone((before) => [...before, person.id]),
  });
  const columns: TableColumn<UserDetail>[] = [
    {
      key: "name",
      header: t("Name"),
      rowHeader: true,
      cell: (person) => (
        <>
          <Link to="/admin/people/$id" params={{ id: person.id }} className="app-item-link" quiet>
            <span>{person.name}</span>
          </Link>
          <span className="app-item-description app-item-description--flush">
            {person.emailVerified
              ? person.email
              : t("{email}, not verified", { email: person.email })}
          </span>
        </>
      ),
    },
    {
      key: "groups",
      header: t("Groups"),
      hideOnPhone: true,
      cell: (person) => (
        <span className="people-groups-cell">
          {membershipsOf(person)
            .map((membership) => membership.group.name)
            .join(", ")}
        </span>
      ),
    },
    {
      key: "status",
      header: t("Status"),
      cell: (person) => (
        <span className="people-status" data-status={statusOf(person)}>
          {statusWords(person)}
        </span>
      ),
    },
    {
      key: "signed-in",
      header: t("Last signed in"),
      hideOnPhone: true,
      cell: (person) =>
        person.lastSignInAt ? (
          <span className="app-item-meta">{formatRelative(person.lastSignInAt)}</span>
        ) : (
          <span className="app-item-meta people-never">{t("Never")}</span>
        ),
    },
  ];
  return (
    <>
      <Table
        caption={t("People")}
        columns={columns}
        rows={people.filter((person) => !gone.includes(person.id))}
        rowKey={(person) => person.id}
        rowLabel={(person) => person.name}
        rowActions={actions.entries}
        density="comfortable"
      />
      {actions.dialogs}
    </>
  );
}

/**
 * What someone invited into the chosen groups may do in the shared
 * collection, in Everyone and those groups, as the server says it, with
 * the way to change it. Nothing when they would have no access there.
 */
function InvitationLine({ groupIds }: { groupIds: readonly string[] }) {
  // Asked afresh each time the form shows and forgotten when it goes: an
  // answer from an earlier opening may be out of date, so none is shown.
  // Each answer is kept with the groups it was asked for: when the chosen
  // groups change, the form asks again, the question nobody waits for is
  // stopped, and nothing is said until the answer for these groups comes.
  const query = useQuery({
    ...apiQuery(userRoutes.invitationAccess, { query: { groupIds: [...groupIds].sort() } }),
    staleTime: 0,
    gcTime: 0,
  });
  const access = query.data;
  if (!access) return null;
  const name = access.collection.name;
  const said =
    access.level === "edit"
      ? t("They will be able to open and change what is in {name}.", { name })
      : access.level === "view"
        ? t("They will be able to open what is in {name}.", { name })
        : null;
  if (said === null) return null;
  return (
    <p className="people-invite-access">
      {said}{" "}
      <Link
        to="/admin/permissions/collections"
        aria-label={t("Change what everyone may do in {name}", { name })}
      >
        {t("Change")}
      </Link>
    </p>
  );
}

/**
 * Inviting someone: their name, email, and groups, then the link to pass
 * on, shown once. Nobody is emailed: the administrator sends the link. The
 * link is held only while it is shown: closing the dialog forgets it, and
 * the request that made it keeps nothing in a cache.
 */
function InviteDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const groups = useQuery({ ...groupsQuery(), enabled: open });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [tried, setTried] = useState(false);
  // The link is null where single sign-on is required: the person signs in through a provider.
  const [made, setMade] = useState<{ name: string; link: OneTimeLink | null } | null>(null);
  const [error, setError] = useState<unknown>(null);

  const leaving = useLeaveSignal();
  const once = useOneAtATime<"invite">();
  const inviting = once.isPending("invite");
  useEffect(() => {
    if (!open) return;
    setName("");
    setEmail("");
    setChosen([]);
    setTried(false);
    setError(null);
    // Closing forgets the link.
    return () => setMade(null);
  }, [open]);

  const server =
    isNoviError(error) && error.code === "invalid-request"
      ? serverFieldErrors(error.details, "body")
      : {};
  const nameError = tried && name.trim() === "" ? t("A name is needed.") : server.name;
  const emailError =
    tried && email.trim() === ""
      ? t("An email address is needed.")
      : (server.email ??
        (isNoviError(error) && error.code === "conflict" ? error.message : undefined));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "" || email.trim() === "") return;
    const body = { name: name.trim(), email: email.trim(), groupIds: chosen };
    void once.run("invite", async () => {
      setError(null);
      try {
        const created = await call(userRoutes.create, { body }, { signal: leaving() });
        setMade({ name: created.user.name, link: created.invitation });
        await invalidatePeople(queryClient);
      } catch (caught) {
        if (!isAbort(caught)) setError(caught);
      }
    });
  };
  const fieldError = nameError ?? emailError;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      // Once they are invited the link is there to copy, while the list is read again.
      held={inviting && made === null}
      title={
        made?.link
          ? t("Invitation for {name}", { name: made.name })
          : made
            ? t("{name} is added", { name: made.name })
            : t("Invite someone")
      }
    >
      {made?.link ? (
        <LinkView link={made.link} kind="invitation" onDone={() => onOpenChange(false)} />
      ) : made ? (
        <div className="app-dialog-form">
          <p>
            {t(
              "Single sign-on is required here, so there is no invitation link. They sign in through your organization's provider.",
            )}
          </p>
          <DialogFooter>
            <Button variant="primary" onClick={() => onOpenChange(false)} autoFocus>
              {t("Done")}
            </Button>
          </DialogFooter>
        </div>
      ) : (
        <form className="app-dialog-form" onSubmit={submit} noValidate>
          <Field label={t("Name")} error={nameError}>
            <TextField
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              maxLength={255}
            />
          </Field>
          <Field label={t("Email")} error={emailError}>
            <TextField
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={254}
            />
          </Field>
          {groups.data ? (
            <GroupsField groups={groups.data.groups} chosen={chosen} onChange={setChosen} />
          ) : null}
          <InvitationLine groupIds={chosen} />
          <DialogError error={error !== null && !fieldError ? error : null} />
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)} disabled={inviting}>
              {t("Cancel")}
            </Button>
            <Button type="submit" variant="primary" loading={inviting}>
              {t("Invite")}
            </Button>
          </DialogFooter>
        </form>
      )}
    </Dialog>
  );
}
