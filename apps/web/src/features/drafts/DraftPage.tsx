import { type Dashboard, type Draft, dashboardRoutes, draftRoutes, isNoviError } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { LayoutDashboard } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiQuery, useMe } from "../../api/index.ts";
import { type KeptWork, useKeptWork } from "../../app/keep.ts";
import { Page } from "../../app/shell/Page.tsx";
import { t } from "../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Loading,
  PageHeader,
  SkeletonText,
} from "../../ui/index.ts";
import "../dashboards/dashboard.css";
import { DashboardView } from "../dashboards/Dashboard.tsx";
import { draftOf, type DashboardDraft as Edit } from "../dashboards/document.ts";
import { NewDashboardDialog } from "../dashboards/NewDashboardDialog.tsx";
import { peekStashedEdit, stashEdit } from "../dashboards/stash.ts";
import { draftAddress } from "../questions/draft.ts";

const route = getRouteApi("/app/drafts/$id");

/**
 * `/drafts/:id`, where an agent's draft opens: the page the person knows
 * takes it as unsaved changes. A question's opens on the question page; a
 * dashboard's in its editor, a new one at the draft's address. Saving
 * names the draft and finishes it. A draft that is not theirs, has
 * expired, was saved already, or went with something deleted for good does
 * not open: the server answers all of them alike.
 */
export function DraftPage() {
  const { id } = route.useParams();
  return <OpenDraft key={id} id={id} />;
}

function OpenDraft({ id }: { id: string }) {
  const keep = useKeptWork();
  const [kept] = useState(() => peekStashedEdit(keep, id));
  const creatingIn = kept?.draft.creatingIn;
  const draft = useQuery({
    ...apiQuery(draftRoutes.get, { params: { id } }),
    staleTime: Infinity,
    gcTime: 0,
    enabled: !creatingIn,
  });
  // Coming back from the question builder must also work if the agent finished the draft meanwhile.
  if (kept && creatingIn) return <NewEditor id={id} edit={{ ...kept.draft, creatingIn }} />;
  if (draft.isPending) {
    return (
      <Page title={t("Draft")}>
        <Loading label={t("Opening the draft")}>
          <SkeletonText lines={3} />
        </Loading>
      </Page>
    );
  }
  if (draft.isError) {
    const error = draft.error;
    return (
      <Page title={t("Draft")}>
        {isNoviError(error) && error.code === "not-found" ? (
          <EmptyState
            title={t("This draft is not available")}
            description={t(
              "It has expired or been saved, what it uses was deleted, or it is someone else's.",
            )}
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not open this draft")}
            error={error}
            onRetry={() => void draft.refetch()}
            headingLevel={1}
          />
        )}
      </Page>
    );
  }
  const data = draft.data;
  if (data.kind === "question") return <OpenQuestion draft={data} />;
  if (data.replaces) return <OpenDashboardChange draft={data} replaces={data.replaces} />;
  return <OpenNewDashboard draft={data} />;
}

type QuestionDraft = Extract<Draft, { kind: "question" }>;
type DashboardDraft = Extract<Draft, { kind: "dashboard" }>;

/** Opens a question's draft on the question page, in place of this address. */
function OpenQuestion({ draft }: { draft: QuestionDraft }) {
  const navigate = useNavigate();
  const keep = useKeptWork();
  useEffect(() => {
    if (draft.replaces) {
      const q = draftAddress(keep, {
        query: draft.query,
        visualization: draft.visualization,
        revision: draft.replaces.revision,
        fromDraft: draft.id,
      });
      void navigate({
        to: "/question/$id",
        params: { id: draft.replaces.id },
        search: { q },
        replace: true,
      });
      return;
    }
    const q = draftAddress(keep, {
      query: draft.query,
      visualization: draft.visualization,
      proposed: { name: draft.name, collectionId: draft.collectionId },
      fromDraft: draft.id,
    });
    void navigate({ to: "/question/new", search: { q }, replace: true });
  }, [draft.id]);
  return (
    <Page title={draft.name}>
      <Loading label={t("Opening the draft")}>
        <SkeletonText lines={3} />
      </Loading>
    </Page>
  );
}

/** Keeps a dashboard's draft as changes made on `dashboard`, for its editor to open with. */
function keepForEditor(keep: KeptWork, dashboard: Dashboard, draft: DashboardDraft): boolean {
  return (
    stashEdit(keep, dashboard.id, {
      revision: dashboard.revision,
      base: draftOf(dashboard),
      draft: draftOf(draft),
      tabId: null,
      fromDraft: draft.id,
    }) !== null
  );
}

/**
 * Opens a draft that changes a dashboard in its editor, when the dashboard
 * is still at the revision the draft was made from. One changed since is
 * not opened over someone else's save.
 */
function OpenDashboardChange({
  draft,
  replaces,
}: {
  draft: DashboardDraft;
  replaces: { id: string; revision: number };
}) {
  const navigate = useNavigate();
  const keep = useKeptWork();
  const dashboard = useQuery({
    ...apiQuery(dashboardRoutes.get, { params: { id: replaces.id } }),
    staleTime: 0,
  });
  const [unkept, setUnkept] = useState(false);
  const opened = useRef(false);
  const current = dashboard.data;
  const fits = current !== undefined && current.revision === replaces.revision;
  useEffect(() => {
    if (!fits || opened.current || current === undefined) return;
    opened.current = true;
    if (!keepForEditor(keep, current, draft)) {
      setUnkept(true);
      return;
    }
    void navigate({
      to: "/dashboard/$id",
      params: { id: current.id },
      search: {},
      replace: true,
    });
  }, [fits]);

  if (dashboard.isError) {
    return (
      <Page title={draft.name}>
        <ErrorState
          title={t("Novi could not open the dashboard this draft changes")}
          error={dashboard.error}
          onRetry={() => void dashboard.refetch()}
          headingLevel={1}
        />
      </Page>
    );
  }
  if (current !== undefined && !fits) {
    return (
      <Page title={draft.name}>
        <EmptyState
          title={t("The dashboard changed since this draft was made")}
          description={t("Ask for a new draft of the dashboard as it is now.")}
          headingLevel={1}
          action={
            <ButtonLink
              to="/dashboard/$id"
              params={{ id: current.id }}
              search={{}}
              icon={<LayoutDashboard aria-hidden />}
            >
              {t("Open the dashboard")}
            </ButtonLink>
          }
        />
      </Page>
    );
  }
  if (unkept) {
    return (
      <Page title={draft.name}>
        <EmptyState
          title={t("Novi could not keep this draft in this tab")}
          description={t("Allow this site to store data, then open the link again.")}
          headingLevel={1}
        />
      </Page>
    );
  }
  return (
    <Page title={draft.name}>
      <Loading label={t("Opening the draft")}>
        <SkeletonText lines={3} />
      </Loading>
    </Page>
  );
}

/** Choosing a name and collection for the editor writes nothing to either. */
function OpenNewDashboard({ draft }: { draft: DashboardDraft }) {
  const me = useMe();
  const [open, setOpen] = useState(true);
  const [choice, start] = useState<{
    name: string;
    description: string | null;
    collectionId: string;
  }>();
  if (choice)
    return (
      <NewEditor
        id={draft.id}
        edit={{
          ...draftOf(draft),
          name: choice.name,
          description: choice.description,
          creatingIn: choice.collectionId,
        }}
      />
    );
  return (
    <Page title={draft.name}>
      <PageHeader title={draft.name} description={draft.description} />
      <div>
        <Button variant="primary" onClick={() => setOpen(true)}>
          {t("Open editor")}
        </Button>
      </div>
      <NewDashboardDialog
        open={open}
        onOpenChange={setOpen}
        collectionId={draft.collectionId ?? me.user.personalCollectionId}
        initial={{ name: draft.name, description: draft.description }}
        onStart={start}
      />
    </Page>
  );
}

/** No saved cards, wires, questions or audience exist until the first save. */
function NewEditor({ id, edit }: { id: string; edit: Edit & { creatingIn: string } }) {
  return (
    <DashboardView
      creating={edit}
      dashboard={{
        id,
        collectionId: edit.creatingIn,
        name: edit.name,
        description: edit.description,
        revision: 0,
        parameters: [],
        tabs: [],
        cards: [],
        questions: [],
        archived: false,
        actions: { edit: true, move: false, trash: false, restore: false },
        audience: { kind: "groups", groups: [], more: 0 },
        copyLeavesOut: 0,
      }}
    />
  );
}
