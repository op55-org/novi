import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { allUnread, authStatusQuery, type ReadAgain } from "../../api/index.ts";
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

type SaySection = (section: string, unread: ReadAgain | undefined) => void;

/** Where a section of the page says that its own reading failed (`useUnread`). */
const SectionContext = createContext<SaySection | null>(null);

/**
 * For a section of a page that reads what it shows by itself, and keeps it
 * when reading it again fails (`keptRead`): the page's one line says so,
 * and its Retry asks for this section too.
 */
export function useUnread(unread: ReadAgain | undefined): void {
  const say = useContext(SectionContext);
  const section = useId();
  const latest = useRef(unread);
  latest.current = unread;
  const failed = unread !== undefined;
  const retrying = unread?.retrying ?? false;
  useEffect(() => {
    if (!failed) return;
    say?.(section, { retrying, retry: () => latest.current?.retry() });
    return () => say?.(section, undefined);
  }, [say, section, failed, retrying]);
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
  /** Where in the page to say that instead, while a part of it fills the screen without the rest. */
  sayIn?: Element | null | undefined;
  children: ReactNode;
}

/** A page of the app: its content, its trail in the header, and its title in the browser. */
export function Page({ title, crumbs, width = "measure", unread, sayIn, children }: PageProps) {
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
  const [sections, setSections] = useState<ReadonlyMap<string, ReadAgain>>(new Map());
  const say = useCallback<SaySection>((section, again) => {
    setSections((now) => {
      const next = new Map(now);
      if (again) next.set(section, again);
      else next.delete(section);
      return next;
    });
  }, []);
  const behind = allUnread(unread, ...sections.values());
  const line = behind ? (
    <p className="app-page__unread" role="status">
      {t("Novi could not read this page again.")}{" "}
      <Button size="compact" variant="quiet" loading={behind.retrying} onClick={behind.retry}>
        {t("Retry")}
      </Button>
    </p>
  ) : null;
  return (
    <>
      {target && trail ? createPortal(<Breadcrumbs>{trail}</Breadcrumbs>, target) : null}
      <div className="app-page" data-width={width}>
        {sayIn ? createPortal(line, sayIn) : line}
        <SectionContext.Provider value={say}>{children}</SectionContext.Provider>
      </div>
    </>
  );
}
