import type { ClickedValue, DownloadFormat } from "@novi/core";
import { createContext, type Dispatch, useContext } from "react";
import type { Downloads } from "../runs/index.ts";
import type { TableReads, VisualizationClickEvent } from "../visualization/index.ts";
import type { EditorAction } from "./editor.ts";
import type { DashboardRunner, Visibility } from "./runs.ts";

/**
 * What every card of a dashboard shares, given once by the page: the
 * runner, where cards are, and the page's actions. The actions are read
 * through the page's latest state, so they keep their identity and a card
 * is not drawn again when the page changes around it.
 */
export interface CardActions {
  /** A click on a card's visualization: its menu, or a filter set at once (a brush). */
  click(cardId: string, event: VisualizationClickEvent): void;
  /**
   * Whether a click standing for these values on a card does anything: a
   * drill its question offers for the kind of target, or a filter wired to
   * the card that takes one of the values. Yes while the card's reading is
   * still coming, as its menu then waits for it.
   */
  takes(cardId: string, values: readonly ClickedValue[]): boolean;
  download(cardId: string, format: DownloadFormat): void;
  /**
   * How a card's table the row limit cut reads on: windows of the card as
   * the dashboard saved it, under the filters' values the page runs it
   * with; undefined while editing and for a card the page cannot read so.
   * The same object while what it reads is the same. Ask only for an
   * answer that is not out of date.
   */
  reads(cardId: string): TableReads | undefined;
  /** Opens a filter's control in the bar (its settings while editing). */
  openFilter(parameterId: string): void;
  /** Opens the drawer that changes how a card is drawn, here only. */
  openVisualization(cardId: string): void;
  /** Asks which saved question a card shows instead. */
  replaceQuestion(cardId: string): void;
  /** Opens the dashboard's own question a card shows on the question page, to change it. */
  editQuestion(cardId: string): void;
  /** Removes a card from the draft, saying so with Undo. */
  remove(cardId: string): void;
  /** Shows a card's answer at the window's size, inside the dashboard, until Escape or Back. */
  expand(cardId: string): void;
  /** Says something to assistive technology: where a card moved. */
  announce(text: string): void;
}

export interface DashboardEnvironment {
  dashboardId: string;
  /**
   * Whether the page shows a phone's layout, cards stacked in reading
   * order: then a card is moved a step in that order from its menu, and
   * not placed on the grid.
   */
  phone: boolean;
  runner: DashboardRunner;
  /** Follows a card's element: whether it is in the window, near it, or far. */
  observe(element: HTMLElement, id: string): () => void;
  dispatch: Dispatch<EditorAction>;
  actions: CardActions;
  /** The text cards being written, by id: each says so, and one named here opens for it. */
  writing: Set<string>;
  /** The page's downloads, by the card's answer each was started from. */
  downloads: Downloads;
  /** Whether the person may edit the dashboard. */
  mayChange: boolean;
  /** Whether the person may open one of the dashboard's own questions to change it. */
  mayEdit(question: EditedQuestion): MayEdit;
}

/**
 * Whether the person may open a question to change it, by what they may do
 * on its data source. Editing is offered on a yes alone: while that is
 * being asked, the first time or again, and where it could not be, the
 * page does not know.
 */
export type MayEdit =
  | { answer: "yes" }
  /** What it needs that they do not have, in a line. */
  | { answer: "no"; why: string }
  | { answer: "asking" }
  | { answer: "failed"; askAgain: () => void };

/** What decides whether one of the dashboard's own questions can be opened to change it. */
export interface EditedQuestion {
  queryType: "structured" | "native";
  datasourceId: string;
}

export const DashboardContext = createContext<DashboardEnvironment | null>(null);

/** The cards of the tab shown, by id, in reading order: the order a phone stacks them in. */
export const CardOrderContext = createContext<readonly string[]>([]);

/** The cards of the tab shown in reading order, for a card to know its place among them. */
export function useCardOrder(): readonly string[] {
  return useContext(CardOrderContext);
}

/** The dashboard a card is on; a card outside one is a mistake in the code. */
export function useDashboard(): DashboardEnvironment {
  const environment = useContext(DashboardContext);
  if (!environment) throw new Error("A dashboard card was rendered outside its dashboard.");
  return environment;
}

/**
 * Follows cards' elements and tells the runner where each is: in the
 * window, within a window's height of it (run ahead), or far (not run).
 * Without `IntersectionObserver` every card counts as in view.
 */
export class VisibilityTracker {
  readonly #report: (id: string, visibility: Visibility) => void;
  readonly #visible: IntersectionObserver | null;
  readonly #near: IntersectionObserver | null;
  #ids = new WeakMap<Element, string>();
  #state = new Map<string, { visible: boolean; near: boolean }>();

  constructor(report: (id: string, visibility: Visibility) => void) {
    this.#report = report;
    if (typeof IntersectionObserver === "undefined") {
      this.#visible = null;
      this.#near = null;
      return;
    }
    this.#visible = new IntersectionObserver((entries) => this.#update(entries, "visible"));
    this.#near = new IntersectionObserver((entries) => this.#update(entries, "near"), {
      rootMargin: "100% 0px 100% 0px",
    });
  }

  observe = (element: HTMLElement, id: string): (() => void) => {
    this.#ids.set(element, id);
    if (!this.#visible || !this.#near) {
      this.#report(id, "visible");
      return () => {};
    }
    this.#visible.observe(element);
    this.#near.observe(element);
    return () => {
      this.#visible?.unobserve(element);
      this.#near?.unobserve(element);
      this.#state.delete(id);
      this.#report(id, "far");
    };
  };

  disconnect(): void {
    this.#visible?.disconnect();
    this.#near?.disconnect();
  }

  #update(entries: IntersectionObserverEntry[], which: "visible" | "near"): void {
    for (const entry of entries) {
      const id = this.#ids.get(entry.target);
      if (id === undefined) continue;
      const state = this.#state.get(id) ?? { visible: false, near: false };
      state[which] = entry.isIntersecting;
      this.#state.set(id, state);
      this.#report(id, state.visible ? "visible" : state.near ? "near" : "far");
    }
  }
}
