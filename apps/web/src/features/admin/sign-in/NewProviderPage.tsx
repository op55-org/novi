import "./sign-in.css";
import type { SignInProviderKind } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { useRef } from "react";
import { allUnread, keptRead } from "../../../api/index.ts";
import { ofSameThing } from "../../../app/shell/keyboard.ts";
import { t } from "../../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  LinkList,
  LinkListItem,
  Loading,
  PageHeader,
  Skeleton,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { groupsQuery, isForbidden } from "../people/data.ts";
import { providerKindsQuery } from "./data.ts";
import { ProviderForm } from "./ProviderForm.tsx";

/**
 * Adding a sign-in provider: which kind, when the server offers more than
 * one, then that kind's form, with the callback address to register first.
 * The kind is in the address, so the browser's Back returns to the choice.
 */
export function NewProviderPage() {
  const search: { type?: string | undefined } = useSearch({ strict: false });
  const kinds = useQuery(providerKindsQuery());
  const groups = useQuery(groupsQuery());
  const keptKinds = keptRead(kinds);
  const keptGroups = keptRead(groups);
  const offered = kinds.data?.kinds ?? [];
  const chosen =
    offered.find((kind) => kind.type === search.type) ??
    (search.type === undefined && offered.length === 1 ? offered[0] : undefined);
  const title = t("Add a provider");
  const crumbs = [
    <Link key="sign-in" to="/admin/sign-in" quiet>
      {t("Sign-in")}
    </Link>,
    title,
  ];
  return (
    <AdminScreen
      area="sign-in"
      title={title}
      crumbs={crumbs}
      unread={allUnread(keptKinds.unread, keptGroups.unread)}
    >
      <PageHeader title={title} />
      {keptKinds.state === "pending" || keptGroups.state === "pending" ? (
        <Loading label={t("Loading the kinds of provider")}>
          <div className="app-list-skeleton">
            {Array.from({ length: 2 }, (_, index) => (
              <div key={index}>
                <Skeleton width={160} />
              </div>
            ))}
          </div>
        </Loading>
      ) : keptKinds.state === "lost" || keptGroups.state === "lost" ? (
        isForbidden(kinds.error ?? groups.error) ? (
          <EmptyState title={t("You don't have access to sign-in")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the kinds of provider")}
            error={kinds.error ?? groups.error}
            onRetry={() => {
              void kinds.refetch();
              void groups.refetch();
            }}
            retrying={kinds.isRefetching || groups.isRefetching}
          />
        )
      ) : chosen ? (
        <NewProviderForm
          kind={chosen}
          groups={keptGroups.data.groups}
          several={offered.length > 1}
        />
      ) : search.type === undefined ? (
        <KindPicker kinds={offered} />
      ) : (
        <EmptyState
          title={t("This server does not offer that kind of provider")}
          action={
            <ButtonLink to="/admin/sign-in/new" search={{}} variant="primary">
              {t("Choose a kind of provider")}
            </ButtonLink>
          }
        />
      )}
    </AdminScreen>
  );
}

function KindPicker({ kinds }: { kinds: SignInProviderKind[] }) {
  if (kinds.length === 0) {
    return (
      <EmptyState
        title={t("This server offers no kinds of provider")}
        description={t("Whoever runs Novi's server can say why.")}
      />
    );
  }
  return (
    <LinkList label={t("Kinds of provider")} className="signin-kinds">
      {kinds.map((kind) => (
        <LinkListItem
          key={kind.type}
          link={<Link to="/admin/sign-in/new" search={{ type: kind.type }} quiet />}
          name={kind.displayName}
        />
      ))}
    </LinkList>
  );
}

function NewProviderForm({
  kind,
  groups,
  several,
}: {
  kind: SignInProviderKind;
  groups: Parameters<typeof ProviderForm>[0]["groups"];
  several: boolean;
}) {
  const router = useRouter();
  const navigate = useNavigate();
  const toast = useToast();
  const made = useRef(false);
  return (
    <ProviderForm
      key={kind.type}
      kind={kind}
      groups={groups}
      onSaved={(provider, left) => {
        toast({
          tone: "success",
          title: made.current ? t("Saved") : t("Added {name}", { name: provider.name }),
        });
        made.current = true;
        // What was changed while it was being added is saved here first.
        if (!left) {
          void navigate({
            to: "/admin/sign-in/$id",
            params: { id: provider.id },
            search: {},
            ...ofSameThing(router),
          });
        }
      }}
      cancel={
        several ? (
          <ButtonLink to="/admin/sign-in/new" search={{}} variant="quiet">
            {t("Choose another kind")}
          </ButtonLink>
        ) : undefined
      }
    />
  );
}
