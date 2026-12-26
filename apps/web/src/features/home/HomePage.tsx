import "./home.css";
import { datasourceRoutes, type Item, searchRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { apiQuery, keptRead, useMe } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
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
} from "../../ui/index.ts";
import { collectionParam, itemIcon, itemKind } from "../collections/items.tsx";

/** Home: what the person opened recently; for someone new, the one obvious next step. */
export function HomePage() {
  const me = useMe();
  const recents = useQuery(apiQuery(searchRoutes.recents));
  const kept = keptRead(recents);
  const firstName = me.user.name.split(/\s+/)[0] ?? me.user.name;

  return (
    <Page title={t("Home")} unread={kept.unread}>
      <PageHeader title={t("Hello, {name}", { name: firstName })} />
      {kept.state === "pending" ? (
        <Loading label={t("Loading recent items")}>
          <div className="app-list-skeleton">
            {[48, 36, 42].map((width) => (
              <div key={width}>
                <Skeleton width={16} height={16} />
                <Skeleton width={`${width}%`} />
              </div>
            ))}
          </div>
        </Loading>
      ) : kept.state === "lost" ? (
        <ErrorState
          title={t("Novi could not load what you opened recently")}
          error={kept.error}
          onRetry={kept.retry}
          retrying={kept.retrying}
        />
      ) : kept.data.items.length === 0 ? (
        <GettingStarted />
      ) : (
        <section className="home__recents" aria-labelledby="home-recents">
          <h2 className="home__section-title" id="home-recents">
            {t("Recently opened")}
          </h2>
          <LinkList label={t("Recently opened")}>
            {kept.data.items.map((item) => (
              <LinkListItem
                key={`${item.type}:${item.id}`}
                link={itemLink(item)}
                icon={itemIcon(item.type)}
                name={item.name}
                meta={`${itemKind(item.type)} · ${t("changed {when}", { when: formatRelative(item.updatedAt) })}`}
              />
            ))}
          </LinkList>
        </section>
      )}
    </Page>
  );
}

/** The link to an item's page, empty: the list draws the row inside it. */
function itemLink(item: Item): ReactElement<{ className?: string; children?: ReactNode }> {
  if (item.type === "collection") {
    return <Link to="/collection/$id" params={{ id: collectionParam(item.id) }} quiet />;
  }
  if (item.type === "dashboard") return <Link to="/dashboard/$id" params={{ id: item.id }} quiet />;
  return <Link to="/question/$id" params={{ id: item.id }} quiet />;
}

/**
 * The first step for someone with nothing opened yet: an administrator
 * without a data source connects one; everyone else asks a question.
 */
function GettingStarted() {
  const me = useMe();
  const canConnect = me.isAdmin || me.can.manageDataSources;
  const sources = useQuery({ ...apiQuery(datasourceRoutes.list), enabled: canConnect });
  if (canConnect && sources.isPending) {
    return (
      <Loading>
        <Skeleton width={240} height={24} />
      </Loading>
    );
  }
  const noData = canConnect && sources.data?.datasources.length === 0;
  const upload = me.can.uploadFiles ? (
    <ButtonLink to="/upload" search={{}}>
      {t("Upload a file")}
    </ButtonLink>
  ) : null;
  return noData ? (
    <EmptyState
      title={t("Connect your data")}
      action={
        <div className="home-actions">
          <ButtonLink to="/admin/datasources" variant="primary">
            {t("Add a data source")}
          </ButtonLink>
          {upload}
        </div>
      }
    />
  ) : (
    <EmptyState
      title={t("Ask your first question")}
      action={
        <div className="home-actions">
          <ButtonLink to="/question/new" search={{}} variant="primary">
            {t("New question")}
          </ButtonLink>
          {upload}
        </div>
      }
    />
  );
}
