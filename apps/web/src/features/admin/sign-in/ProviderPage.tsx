import "./sign-in.css";
import { type SignInFailure, type SignInProvider, signInProviderRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { Ellipsis } from "lucide-react";
import { useState } from "react";
import { call } from "../../../api/index.ts";
import { useOneAtATime } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Badge,
  Button,
  ButtonLink,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  IconButton,
  Link,
  Loading,
  Menu,
  Notice,
  PageHeader,
  Skeleton,
  SkeletonText,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { groupsQuery, isForbidden, isNotFound } from "../people/data.ts";
import { invalidateSignIn, providerKindsQuery, providerQuery } from "./data.ts";
import { ProviderForm } from "./ProviderForm.tsx";
import { Trial } from "./Trial.tsx";

/**
 * One sign-in provider: whether it is on, in its title row, with deleting
 * it in the row's menu; its settings and rules; and trying it.
 */
export function ProviderPage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const search: { "trial-failed"?: SignInFailure | undefined } = useSearch({ strict: false });
  const toast = useToast();
  const provider = useQuery(providerQuery(id));
  const kinds = useQuery(providerKindsQuery());
  const groups = useQuery(groupsQuery());
  const title = provider.data?.name ?? t("Provider");
  const crumbs = [
    <Link key="sign-in" to="/admin/sign-in" quiet>
      {t("Sign-in")}
    </Link>,
    title,
  ];

  if (provider.isPending || (provider.data && (kinds.isPending || groups.isPending))) {
    return (
      <AdminScreen area="sign-in" title={title} crumbs={crumbs}>
        <Loading label={t("Loading the provider")}>
          <Skeleton width={260} height={28} />
          <div className="signin-gap" />
          <SkeletonText lines={6} />
        </Loading>
      </AdminScreen>
    );
  }
  // A read that fails once the provider is shown leaves it shown, with what is typed in its form.
  const lost =
    provider.isError &&
    (provider.data === undefined || isForbidden(provider.error) || isNotFound(provider.error));
  if (lost || provider.data === undefined) {
    return (
      <AdminScreen area="sign-in" title={title} crumbs={crumbs}>
        {isForbidden(provider.error) ? (
          <EmptyState title={t("You don't have access to sign-in")} headingLevel={1} />
        ) : isNotFound(provider.error) ? (
          <EmptyState
            title={t("This provider does not exist")}
            description={t("It may have been deleted, or the link is mistyped.")}
            action={
              <ButtonLink to="/admin/sign-in" variant="primary">
                {t("See all providers")}
              </ButtonLink>
            }
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not load this provider")}
            error={provider.error}
            onRetry={() => void provider.refetch()}
            retrying={provider.isRefetching}
            headingLevel={1}
          />
        )}
      </AdminScreen>
    );
  }

  const detail = provider.data;
  const kind = kinds.data?.kinds.find((candidate) => candidate.type === detail.type);
  return (
    <AdminScreen area="sign-in" title={title} crumbs={crumbs}>
      <ProviderHeader provider={detail} />
      {kind && groups.data ? (
        <ProviderForm
          key={detail.id}
          kind={kind}
          saved={detail}
          groups={groups.data.groups}
          onSaved={() => toast({ tone: "success", title: t("Saved") })}
          trial={(tools) => (
            <Trial
              provider={detail}
              tools={tools}
              failed={search["trial-failed"]}
              groups={groups.data.groups}
            />
          )}
        />
      ) : kinds.isError || groups.isError ? (
        <ErrorState
          title={t("Novi could not load this provider's form")}
          error={kinds.error ?? groups.error}
          onRetry={() => {
            void kinds.refetch();
            void groups.refetch();
          }}
          retrying={kinds.isRefetching || groups.isRefetching}
          size="compact"
        />
      ) : (
        <Notice
          tone="danger"
          role="note"
          title={t("This server cannot use {kind}", { kind: detail.typeName })}
        >
          {t("No one signs in through it. Whoever runs Novi's server can add it back.")}
        </Notice>
      )}
    </AdminScreen>
  );
}

/** The provider's name, whether it is on, turning it on or off, and deleting it. */
function ProviderHeader({ provider }: { provider: SignInProvider }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const once = useOneAtATime<"enable">();
  const [deleting, setDeleting] = useState(false);
  const turning = once.isPending("enable");

  const setEnabled = (enabled: boolean) =>
    void once.run("enable", async () => {
      try {
        const answer = await call(signInProviderRoutes.setEnabled, {
          params: { id: provider.id },
          body: { enabled },
        });
        queryClient.setQueryData(providerQuery(provider.id).queryKey, answer);
        toast({
          tone: "success",
          title: enabled
            ? t("People can sign in through {name}", { name: provider.name })
            : t("Turned off {name}", { name: provider.name }),
        });
      } catch (error) {
        toast({
          tone: "error",
          title: enabled
            ? t("Novi could not turn on {name}", { name: provider.name })
            : t("Novi could not turn off {name}", { name: provider.name }),
          description: error instanceof Error ? error.message : undefined,
        });
      } finally {
        void invalidateSignIn(queryClient);
      }
    });

  const remove = async () => {
    await call(signInProviderRoutes.delete, { params: { id: provider.id } });
    toast({ tone: "success", title: t("Deleted {name}", { name: provider.name }) });
    await navigate({ to: "/admin/sign-in" });
    queryClient.removeQueries({ queryKey: providerQuery(provider.id).queryKey });
    await invalidateSignIn(queryClient);
  };

  return (
    <>
      <PageHeader
        title={provider.name}
        description={
          <span className="signin-head">
            <span>{provider.typeName}</span>
            {provider.enabled ? <Badge tone="success">{t("On")}</Badge> : <Badge>{t("Off")}</Badge>}
          </span>
        }
        actions={
          <>
            <Button
              variant={provider.enabled ? "secondary" : "primary"}
              loading={turning}
              disabled={!provider.typeAvailable && !provider.enabled}
              onClick={() => setEnabled(!provider.enabled)}
            >
              {provider.enabled ? t("Turn off") : t("Turn on")}
            </Button>
            <Menu
              align="end"
              trigger={<IconButton variant="quiet" label={t("More")} icon={<Ellipsis />} />}
              entries={[
                { label: t("Delete provider"), danger: true, onSelect: () => setDeleting(true) },
              ]}
            />
          </>
        }
      />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        tone="danger"
        title={t("Delete {name}?", { name: provider.name })}
        description={
          provider.people > 0
            ? t(
                "{count} people sign in through it. They lose this way to sign in, and the groups and attributes it gave them. This cannot be undone.",
                { count: provider.people },
              )
            : t("This cannot be undone.")
        }
        confirmLabel={t("Delete provider")}
        onConfirm={remove}
      />
    </>
  );
}
