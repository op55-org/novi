import "./sign-in.css";
import {
  type ProviderImpact,
  type SignInFailure,
  type SignInProvider,
  signInProviderRoutes,
} from "@novi/core";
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
import {
  invalidateSignIn,
  providerImpactQuery,
  providerKindsQuery,
  providerQuery,
} from "./data.ts";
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
              kind={kind}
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

/** What a confirmation says turning a provider off, or deleting it, does now, in sentences. */
function impactWords(
  impact: ProviderImpact | undefined,
  failed: boolean,
  action: "turnOff" | "delete",
): { words: string; refused: boolean } {
  if (impact === undefined) {
    return {
      words: failed
        ? t("Novi could not count who this signs out. Close this and try again.")
        : t("Counting who this signs out…"),
      refused: true,
    };
  }
  const refused = impact.refused[action];
  if (refused === "required") {
    return {
      words: t(
        "Single sign-on is required and this is the only provider people can sign in through. Stop requiring single sign-on first.",
      ),
      refused: true,
    };
  }
  if (refused === "last-administrator") {
    return {
      words: t(
        "No administrator who can sign in would be left. First make someone who signs in another way an administrator.",
      ),
      refused: true,
    };
  }
  const said: string[] = [];
  if (impact.signedOut > 0) {
    said.push(
      impact.endsYourSession
        ? t("{count} people signed in through it are signed out, you among them.", {
            count: impact.signedOut,
          })
        : t("{count} people signed in through it are signed out.", { count: impact.signedOut }),
    );
  }
  if (impact.loseWayIn > 0) {
    said.push(t("{count} people have no other way to sign in.", { count: impact.loseWayIn }));
  }
  if (action === "delete") {
    if (impact.memberships > 0) {
      said.push(
        t("{count} memberships it gave end, in {groups}.", {
          count: impact.memberships,
          groups: impact.groups.map((group) => group.name).join(", "),
        }),
      );
    }
    if (impact.attributes > 0) {
      said.push(t("{count} attributes it gave are removed.", { count: impact.attributes }));
    }
    said.push(t("This cannot be undone."));
  }
  if (said.length === 0) said.push(t("No one is signed in through it now."));
  return { words: said.join(" "), refused: false };
}

/** The provider's name, whether it is on, turning it on or off, and deleting it. */
function ProviderHeader({ provider }: { provider: SignInProvider }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const once = useOneAtATime<"enable">();
  const [asking, setAsking] = useState<"turnOff" | "delete" | null>(null);
  const turning = once.isPending("enable");
  // Read when a confirmation opens, and dropped when it closes.
  const impact = useQuery({ ...providerImpactQuery(provider.id), enabled: asking !== null });
  const said = impactWords(impact.data, impact.isError, asking ?? "delete");

  const setEnabled = (enabled: boolean) =>
    once.run("enable", async () => {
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
        // Turning off is confirmed in a dialog, which shows its own failure.
        if (!enabled) throw error;
        toast({
          tone: "error",
          title: t("Novi could not turn on {name}", { name: provider.name }),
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
              loading={turning && asking === null}
              disabled={!provider.typeAvailable && !provider.enabled}
              onClick={() => {
                if (turning) return;
                if (provider.enabled) setAsking("turnOff");
                else void setEnabled(true);
              }}
            >
              {provider.enabled ? t("Turn off") : t("Turn on")}
            </Button>
            <Menu
              align="end"
              trigger={<IconButton variant="quiet" label={t("More")} icon={<Ellipsis />} />}
              entries={[
                { label: t("Delete provider"), danger: true, onSelect: () => setAsking("delete") },
              ]}
            />
          </>
        }
      />
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        tone="danger"
        title={
          asking === "turnOff"
            ? t("Turn off {name}?", { name: provider.name })
            : t("Delete {name}?", { name: provider.name })
        }
        description={said.words}
        confirmDisabled={said.refused}
        confirmLabel={asking === "turnOff" ? t("Turn off") : t("Delete provider")}
        onConfirm={() => (asking === "turnOff" ? setEnabled(false) : remove())}
      />
    </>
  );
}
