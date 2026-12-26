import { createContext, useContext } from "react";
import type { Keyboard } from "./keyboard.ts";

/** What pages and the shell's parts share. */
export interface ShellContextValue {
  /** Where a page's breadcrumbs are drawn, in the header. */
  crumbsTarget: HTMLElement | null;
  /** Where the keyboard is as one page goes and the next comes. */
  keyboard: Keyboard;
  /** Each explicit New command starts a separate file, even at the same URL. */
  uploadStart: number;
  newUpload: () => void;
  openSearch: () => void;
  /** Opens the dialog that makes a collection, placed in `parentId` when given. */
  newCollection: (parentId?: string) => void;
  newDashboard: (collectionId?: string) => void;
  /**
   * Opens a new question, in SQL or on the data `q` names when given, to
   * be saved in `collectionId`: the collection being viewed by default, if
   * the person may add to it.
   */
  newQuestion: (start?: {
    mode?: "sql" | undefined;
    q?: string | undefined;
    collectionId?: string | undefined;
  }) => void;
  /** Whether the sidebar shows icons only. */
  collapsed: boolean;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

export function useShell(): ShellContextValue {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell is for pages inside the app's shell.");
  return shell;
}

/** The shell, or null outside it (sign-in pages, the gallery). */
export function useMaybeShell(): ShellContextValue | null {
  return useContext(ShellContext);
}
