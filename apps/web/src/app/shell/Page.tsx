import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { createPortal } from "react-dom";
import { authStatusQuery, type ReadAgain } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Breadcrumbs, Button } from "../../ui/index.ts";
import { useMaybeShell } from "./context.ts";

/** Sets the browser's title: the page's name, then the site's. */
export function useDocumentTitle(title: string): void {
  const queryClient = useQueryClient();
  const site = queryClient.getQueryData(authStatusQuery().queryKey)?.siteName ?? "Novi";
  useEffect(() => {
    document.title = title ? `${title} · ${site}` : site;
  }, [title, site]);
}

export interface PageProps {
  /** The page's name, for the browser's title and the last breadcrumb. */
  title: string;
  /**
   * The path to this page: links above it, then its name. The header shows
   * it only when it has somewhere to go back to (two items or more); a
   * page's name alone would repeat its title.
   */
  crumbs?: ReactNode[];
  /** `measure` for lists and forms (1200 px at most); `full` for dashboards and questions. */
  width?: "measure" | "full" | "narrow";
  /** The latest reading of what the page shows failed (`keptRead`): said above it, with Retry. */
  unread?: ReadAgain | undefined;
  children: ReactNode;
}

/** A page of the app: its content, its trail in the header, and its title in the browser. */
export function Page({ title, crumbs, width = "measure", unread, children }: PageProps) {
  useDocumentTitle(title);
  const shell = useMaybeShell();
  const target = shell?.crumbsTarget ?? null;
  const trail = crumbs !== undefined && crumbs.length > 1 ? crumbs : null;
  return (
    <>
      {target && trail ? createPortal(<Breadcrumbs>{trail}</Breadcrumbs>, target) : null}
      <div className="app-page" data-width={width}>
        {unread ? (
          <p className="app-page__unread" role="status">
            {t("Novi could not read this page again.")}{" "}
            <Button size="compact" variant="quiet" loading={unread.retrying} onClick={unread.retry}>
              {t("Retry")}
            </Button>
          </p>
        ) : null}
        {children}
      </div>
    </>
  );
}
