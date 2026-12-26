import type { Engine } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { type ReactNode, useRef } from "react";
import { keptRead } from "../../../api/index.ts";
import { ofSameThing } from "../../../app/shell/keyboard.ts";
import { t } from "../../../i18n/index.ts";
import {
  Badge,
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
import { AdminDataPage, DataNoAccess } from "./AdminDataPage.tsx";
import { DatasourceForm } from "./DatasourceForm.tsx";
import { enginesQuery, isForbidden } from "./data.ts";

/**
 * Adding a data source: first which engine, from those the server offers,
 * then that engine's form. The engine is in the address, so the browser's
 * Back returns to the choice.
 */
export function NewDatasourcePage() {
  const search: { engine?: string | undefined } = useSearch({ strict: false });
  const engines = useQuery(enginesQuery());
  const kept = keptRead(engines);
  const chosen = engines.data?.engines.find(
    (engine) => !engine.synced?.managedFiles && engine.id === search.engine,
  );
  const title = chosen
    ? t("New data source: {engine}", { engine: chosen.displayName })
    : t("Add a data source");
  const crumbs = [
    <Link key="sources" to="/admin/datasources" quiet>
      {t("Data sources")}
    </Link>,
    title,
  ];

  return (
    <AdminDataPage title={title} crumbs={crumbs} unread={kept.unread}>
      <PageHeader title={chosen ? <WithStatus engine={chosen}>{title}</WithStatus> : title} />
      {kept.state === "pending" ? (
        <Loading label={t("Loading the kinds of database")}>
          <div className="app-list-skeleton ds-engines">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index}>
                <Skeleton width={120} />
              </div>
            ))}
          </div>
        </Loading>
      ) : kept.state === "lost" ? (
        isForbidden(kept.error) ? (
          <DataNoAccess />
        ) : (
          <ErrorState
            title={t("Novi could not load the kinds of database it connects to")}
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
          />
        )
      ) : search.engine === undefined ? (
        <EnginePicker
          engines={kept.data.engines.filter((engine) => !engine.synced?.managedFiles)}
        />
      ) : chosen === undefined ? (
        <EmptyState
          title={t("This server does not connect to that kind of database")}
          action={
            <ButtonLink to="/admin/datasources/new" search={{}} variant="primary">
              {t("Choose a kind of database")}
            </ButtonLink>
          }
        />
      ) : (
        <NewDatasourceForm engine={chosen} />
      )}
    </AdminDataPage>
  );
}

/** An engine's name, or words that end in it, and beside it that it has not met the real thing yet, where it declares so. */
function WithStatus({ engine, children }: { engine: Engine; children: ReactNode }) {
  if (!engine.experimental) return children;
  return (
    <span className="ds-engine-status">
      <span className="ds-engine-status__name">{children}</span> <Badge>{t("Experimental")}</Badge>
    </span>
  );
}

/** The engines the server offers, each a link to its form. */
function EnginePicker({ engines }: { engines: Engine[] }) {
  if (engines.length === 0) {
    return (
      <EmptyState
        title={t("This server offers no kinds of database")}
        description={t("Whoever runs Novi's server can say why.")}
      />
    );
  }
  return (
    <LinkList label={t("Kinds of database")} className="ds-engines">
      {engines.map((engine) => (
        <LinkListItem
          key={engine.id}
          link={<Link to="/admin/datasources/new" search={{ engine: engine.id }} quiet />}
          name={<WithStatus engine={engine}>{engine.displayName}</WithStatus>}
          description={engine.form.sections.find((section) => section.description)?.description}
        />
      ))}
    </LinkList>
  );
}

function NewDatasourceForm({ engine }: { engine: Engine }) {
  const router = useRouter();
  const navigate = useNavigate();
  const toast = useToast();
  const made = useRef(false);
  return (
    <DatasourceForm
      key={engine.id}
      engine={engine}
      onSaved={(detail, left) => {
        toast({
          tone: "success",
          title: made.current ? t("Saved") : t("Connected “{name}”", { name: detail.name }),
        });
        made.current = true;
        // What was changed while it was being connected is saved here first.
        if (!left) {
          void navigate({
            to: "/admin/datasources/$id",
            params: { id: detail.id },
            ...ofSameThing(router),
          });
        }
      }}
      cancel={
        <ButtonLink to="/admin/datasources/new" search={{}} variant="quiet">
          {t("Choose another kind")}
        </ButtonLink>
      }
    />
  );
}
