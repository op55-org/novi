import type { Engine } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ChevronRight, Database, SearchX } from "lucide-react";
import { t } from "../../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  Loading,
  PageHeader,
  Skeleton,
  SkeletonText,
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
  const chosen = engines.data?.engines.find((engine) => engine.id === search.engine);
  const title = chosen
    ? t("Add a {engine} data source", { engine: chosen.displayName })
    : t("Add a data source");
  const crumbs = [
    <Link key="sources" to="/admin/datasources" quiet>
      {t("Data sources")}
    </Link>,
    title,
  ];

  return (
    <AdminDataPage title={title} crumbs={crumbs}>
      <PageHeader
        title={title}
        description={
          chosen
            ? t("Fill in how Novi reaches it, test the connection, then connect.")
            : t("Which kind of database is it?")
        }
      />
      {engines.isPending ? (
        <Loading label={t("Loading the kinds of database")}>
          <div className="ds-engines">
            {Array.from({ length: 4 }, (_, index) => (
              <div key={index} className="ds-engine" aria-hidden>
                <Skeleton width={120} height={20} />
                <SkeletonText lines={2} />
              </div>
            ))}
          </div>
        </Loading>
      ) : engines.isError ? (
        isForbidden(engines.error) ? (
          <DataNoAccess />
        ) : (
          <ErrorState
            title={t("Novi could not load the kinds of database it connects to")}
            error={engines.error}
            onRetry={() => void engines.refetch()}
            retrying={engines.isRefetching}
          />
        )
      ) : search.engine === undefined ? (
        <EnginePicker engines={engines.data.engines} />
      ) : chosen === undefined ? (
        <EmptyState
          icon={<SearchX />}
          title={t("This server does not connect to that kind of database")}
          description={t("Choose one of the kinds it offers.")}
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

/** The engines the server offers, each a link to its form. */
function EnginePicker({ engines }: { engines: Engine[] }) {
  if (engines.length === 0) {
    return (
      <EmptyState
        icon={<Database />}
        title={t("This server offers no kinds of database")}
        description={t(
          "Novi's server has no engines to connect with. Whoever runs it can say why.",
        )}
      />
    );
  }
  return (
    <ul className="ds-engines" aria-label={t("Kinds of database")}>
      {engines.map((engine) => {
        const about = engine.form.sections.find((section) => section.description)?.description;
        return (
          <li key={engine.id}>
            <Link
              to="/admin/datasources/new"
              search={{ engine: engine.id }}
              className="ds-engine"
              quiet
            >
              <span className="ds-engine__name">
                <Database aria-hidden />
                {engine.displayName}
                <ChevronRight aria-hidden className="ds-engine__go" />
              </span>
              {about ? <span className="ds-engine__about">{about}</span> : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function NewDatasourceForm({ engine }: { engine: Engine }) {
  const navigate = useNavigate();
  const toast = useToast();
  return (
    <DatasourceForm
      key={engine.id}
      engine={engine}
      onSaved={(detail) => {
        toast({ tone: "success", title: t("Connected “{name}”", { name: detail.name }) });
        void navigate({ to: "/admin/datasources/$id", params: { id: detail.id } });
      }}
      cancel={
        <ButtonLink to="/admin/datasources/new" search={{}} variant="quiet">
          {t("Choose another kind")}
        </ButtonLink>
      }
    />
  );
}
