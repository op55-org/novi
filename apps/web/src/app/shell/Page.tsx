import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { authStatusQuery } from "../../api/index.ts";
import { Breadcrumbs } from "../../ui/index.ts";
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
  children: ReactNode;
}

/** A page of the app: its content, its trail in the header, and its title in the browser. */
export function Page({ title, crumbs, width = "measure", children }: PageProps) {
  useDocumentTitle(title);
  const shell = useMaybeShell();
  const target = shell?.crumbsTarget ?? null;
  // As React puts one page in place of another, this one hears that it goes before anything of
  // it is taken away, and the other that it came once all of it is there. No key falls between.
  const keyboard = shell?.keyboard;
  useLayoutEffect(() => {
    keyboard?.arrive();
    return () => keyboard?.leave();
  }, [keyboard]);
  const trail = crumbs !== undefined && crumbs.length > 1 ? crumbs : null;
  return (
    <>
      {target && trail ? createPortal(<Breadcrumbs>{trail}</Breadcrumbs>, target) : null}
      <div className="app-page" data-width={width}>
        {children}
      </div>
    </>
  );
}
