import "./sign-in.css";
import { type SignInProviderSummary, type SignInSettings, signInSettingsRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Plus, Settings2 } from "lucide-react";
import { useState } from "react";
import { allUnread, call, keptRead } from "../../../api/index.ts";
import { useOneAtATime } from "../../../app/saving.tsx";
import { locale, t } from "../../../i18n/index.ts";
import {
  Badge,
  ButtonLink,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Link,
  Loading,
  type MenuEntry,
  Notice,
  PageHeader,
  Skeleton,
  Switch,
  Table,
  type TableColumn,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { isForbidden } from "../people/data.ts";
import { invalidateSignIn, providersQuery, signInSettingsQuery } from "./data.ts";

/** The sign-in providers, and whether single sign-on is required. */
export function ProvidersPage() {
  const providers = useQuery(providersQuery());
  const settings = useQuery(signInSettingsQuery());
  const add = (
    <ButtonLink to="/admin/sign-in/new" search={{}} variant="primary" icon={<Plus />}>
      {t("Add a provider")}
    </ButtonLink>
  );
  const kept = keptRead(providers);
  const keptSettings = keptRead(settings);
  const error = providers.error ?? settings.error;
  return (
    <AdminScreen
      area="sign-in"
      title={t("Sign-in")}
      crumbs={[t("Sign-in")]}
      unread={allUnread(kept.unread, keptSettings.unread)}
    >
      <PageHeader
        title={t("Sign-in")}
        actions={providers.data && providers.data.providers.length > 0 ? add : undefined}
      />
      {kept.state === "pending" || keptSettings.state === "pending" ? (
        <Loading label={t("Loading the sign-in providers")}>
          <div className="app-list-skeleton">
            {Array.from({ length: 2 }, (_, index) => (
              <div key={index}>
                <Skeleton width={180} />
                <Skeleton width={80} />
              </div>
            ))}
          </div>
        </Loading>
      ) : kept.state === "lost" || keptSettings.state === "lost" ? (
        isForbidden(error) ? (
          <EmptyState title={t("You don't have access to sign-in")} headingLevel={1} />
        ) : (
          <ErrorState
            title={t("Novi could not load the sign-in providers")}
            error={error}
            onRetry={() => {
              void providers.refetch();
              void settings.refetch();
            }}
            retrying={providers.isRefetching || settings.isRefetching}
          />
        )
      ) : (
        <div className="signin-page">
          {kept.data.providers.length === 0 ? (
            <EmptyState title={t("No sign-in providers yet")} action={add} />
          ) : (
            <ProviderTable providers={kept.data.providers} />
          )}
          <Requirement settings={keptSettings.data} />
        </div>
      )}
    </AdminScreen>
  );
}

function ProviderTable({ providers }: { providers: SignInProviderSummary[] }) {
  const navigate = useNavigate();
  const columns: TableColumn<SignInProviderSummary>[] = [
    {
      key: "name",
      header: t("Name"),
      rowHeader: true,
      cell: (provider) => (
        <Link
          to="/admin/sign-in/$id"
          params={{ id: provider.id }}
          search={{}}
          className="app-item-link"
          quiet
        >
          <span>{provider.name}</span>
        </Link>
      ),
    },
    {
      key: "kind",
      header: t("Kind"),
      hideOnPhone: true,
      cell: (provider) => provider.typeName,
    },
    {
      key: "state",
      header: t("State"),
      cell: (provider) =>
        provider.enabled ? <Badge tone="success">{t("On")}</Badge> : <Badge>{t("Off")}</Badge>,
    },
    {
      key: "people",
      header: t("People"),
      align: "end",
      hideOnPhone: true,
      cell: (provider) => (
        <span className="app-item-meta">{t("{count} people", { count: provider.people })}</span>
      ),
    },
  ];
  const actions = (provider: SignInProviderSummary): MenuEntry[] => [
    {
      label: t("Settings"),
      icon: <Settings2 />,
      onSelect: () =>
        void navigate({ to: "/admin/sign-in/$id", params: { id: provider.id }, search: {} }),
    },
  ];
  return (
    <Table
      caption={t("Sign-in providers")}
      columns={columns}
      rows={providers}
      rowKey={(provider) => provider.id}
      rowLabel={(provider) => provider.name}
      rowActions={actions}
      density="comfortable"
    />
  );
}

/** "Ana Novak, Ben Ode, and 3 more": the people named, and how many are not. */
export function peopleWords(people: SignInSettings["stranded"]): string {
  const names = people.people.map((person) => person.name);
  const more = people.total - names.length;
  const parts = more > 0 ? [...names, t("{count} more", { count: more })] : names;
  return new Intl.ListFormat(locale(), { type: "conjunction" }).format(parts);
}

/**
 * Requiring single sign-on: a switch that asks first, saying what stops
 * and who could not sign in. It is offered on only to an administrator
 * signed in through an enabled provider, which shows it works.
 */
function Requirement({ settings }: { settings: SignInSettings }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const once = useOneAtATime<"require">();
  const [asking, setAsking] = useState<boolean | null>(null);
  const why =
    settings.cannotRequire === "no-provider"
      ? t("First turn on a provider people can sign in through.")
      : settings.cannotRequire === "not-through-provider"
        ? t("Sign in through a provider that is on first, so you know it works.")
        : undefined;
  const stranded = settings.stranded.total;

  const change = async (required: boolean) => {
    // What was asked is what is sent, with the revision the page read.
    const sent = { revision: settings.revision, required };
    await once.run("require", async () => {
      try {
        const answer = await call(signInSettingsRoutes.update, { body: sent });
        queryClient.setQueryData(signInSettingsQuery().queryKey, answer);
        toast({
          tone: "success",
          title: required ? t("Single sign-on is required") : t("Single sign-on is not required"),
        });
      } finally {
        void invalidateSignIn(queryClient);
      }
    });
  };

  return (
    <div className="signin-requirement">
      <Switch
        checked={settings.required}
        disabled={!settings.required && why !== undefined}
        description={!settings.required ? why : undefined}
        onCheckedChange={(next) => setAsking(next)}
      >
        {t("Require single sign-on")}
      </Switch>
      {settings.required && stranded > 0 ? (
        <Notice role="status" title={t("{count} people cannot sign in", { count: stranded })}>
          {peopleWords(settings.stranded)}
        </Notice>
      ) : null}
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={asking ? t("Require single sign-on?") : t("Stop requiring single sign-on?")}
        description={
          asking
            ? stranded > 0
              ? `${t("Password sign-in, invitation links, and reset links stop for everyone.")} ${t(
                  "{count} people could not sign in: {people}.",
                  { count: stranded, people: peopleWords(settings.stranded) },
                )}`
              : t("Password sign-in, invitation links, and reset links stop for everyone.")
            : t("People with a password can sign in with it again, and links work again.")
        }
        confirmLabel={asking ? t("Require single sign-on") : t("Stop requiring it")}
        tone={asking && stranded > 0 ? "danger" : "default"}
        onConfirm={() => change(asking === true)}
      />
    </div>
  );
}
