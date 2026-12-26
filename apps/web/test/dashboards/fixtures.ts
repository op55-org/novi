import type {
  Card,
  CardQuestion,
  CardWiring,
  Dashboard,
  Parameter,
  ParameterTarget,
  QueryColumn,
} from "@novi/core";
import { DATASOURCE } from "../questions/fixtures.tsx";

/** Dashboards and their cards for the dashboard tests: documents that pass the real contracts. */

export const DASHBOARD_ID = "0193b000-0000-7000-8000-000000000001";
const COLLECTION_ID = "0193b000-0000-7000-8000-000000000002";
const NOW = "2026-12-05T10:00:00.000Z";

let counter = 100;
/** A fresh id in the shape the server makes. */
export function id(): string {
  counter += 1;
  return `0193b000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
}

/** A question the person may see, as a card carries it. */
export function shown(
  name: string,
  options: {
    visualization?: string;
    columns?: QueryColumn[];
    queryType?: "structured" | "native";
  } = {},
): CardQuestion {
  return {
    available: true,
    name,
    description: null,
    queryType: options.queryType ?? "structured",
    datasourceId: DATASOURCE,
    visualization: { type: options.visualization ?? "auto", settings: {} },
    resultColumns: options.columns ?? [],
    ownedByDashboard: false,
    audience: { kind: "everyone" },
    canEdit: true,
    revision: 1,
  };
}

type At = { x: number; y: number; w: number; h: number; tabId?: string | null };

/** A question card at a place. */
export function questionCard(
  question: CardQuestion,
  at: At,
  extra: { id?: string; questionId?: string; wiring?: CardWiring[]; title?: string } = {},
): Card {
  return {
    id: extra.id ?? id(),
    tabId: at.tabId ?? null,
    x: at.x,
    y: at.y,
    w: at.w,
    h: at.h,
    kind: "question",
    questionId: extra.questionId ?? id(),
    question,
    overrides: extra.title ? { title: extra.title } : {},
    wiring: extra.wiring ?? [],
  };
}

/** A text card at a place. */
export function textCard(text: string, at: At, cardId = id()): Card {
  return {
    id: cardId,
    tabId: at.tabId ?? null,
    x: at.x,
    y: at.y,
    w: at.w,
    h: at.h,
    kind: "text",
    text,
  };
}

/** A dashboard with these cards and filters, at revision 1, that the person may edit. */
export function dashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: DASHBOARD_ID,
    name: "Shop overview",
    description: null,
    collectionId: COLLECTION_ID,
    parameters: [],
    tabs: [],
    cards: [],
    questions: [],
    revision: 1,
    archived: false,
    audience: { kind: "everyone" },
    createdBy: null,
    updatedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
    copyLeavesOut: 0,
    ...overrides,
  };
}

/** A filter of a type, its slug from its name. */
export function parameter(
  name: string,
  type: Parameter["type"],
  extra: Partial<Parameter> = {},
): Parameter {
  return {
    id: extra.id ?? id().slice(-12),
    name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    type,
    ...extra,
  };
}

/** A target on a structured question's first step: a column of its table. */
export function columnTarget(name: string, stage = 0): ParameterTarget {
  return { type: "column", stage, column: { type: "column", name } };
}
