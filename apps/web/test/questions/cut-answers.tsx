import type { ResultColumn, ResultSet, TableMetadata } from "@novi/core";
import { WindowsFixture } from "@novi/viz/fixtures";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { column, resultOf } from "../dashboards/harness.tsx";
import { orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, savedQuestion } from "./harness.tsx";

/** Orders the row limit cut, over windows that read every one, and the answer's grid as a person meets it. */

export const ID = "0193b000-0000-7000-8000-00000000b501";
export const LIMIT = 2_000;
export const ROWS = 3_000;
export const STATUSES = ["Paid", "Shipped", "Refunded"];

export const COLUMNS: ResultColumn[] = [
  column("id", "ID", "breakout", "integer", { schema: null, table: "orders", column: "id" }),
  column("status", "Status", "breakout", "string", {
    schema: null,
    table: "orders",
    column: "status",
  }),
];

/** Every order: the id, and a status taking turns. */
export const ALL = Array.from({ length: ROWS }, (_, index) => ({
  id: index + 1,
  status: STATUSES[index % 3] ?? null,
}));

/** The answer the row limit cut: its first rows, and what the server says of reading on. */
function cut(readsOn: ResultSet["readsOn"]): ResultSet {
  return {
    ...resultOf(
      COLUMNS,
      ALL.slice(0, LIMIT).map((row) => [row.id, row.status ?? ""]),
    ),
    truncated: true,
    readsOn,
  };
}

/** Orders as a table, saved; a run is cut at the limit, and windows read every order. */
export function shop(readsOn: ResultSet["readsOn"] = true, viewOnly = false) {
  const api = new FakeQuestionApi();
  const seeOnly = (table: TableMetadata): TableMetadata => ({
    ...table,
    access: { level: "view", rowsLimited: false },
  });
  api.tables = [viewOnly ? seeOnly(orders) : orders];
  api.questions.set(ID, {
    ...savedQuestion(ID, "Every order", ordersQuery()),
    visualization: { type: "table", settings: {} },
  });
  api.answer = () => cut(readsOn);
  const windows = new WindowsFixture({ columns: COLUMNS, rows: ALL, estimate: ROWS });
  api.windows = windows;
  return { api, windows };
}

export const answerRegion = () => screen.findByRole("region", { name: "Answer" });

/** The ids of the grid's rows in view, once some are read. */
export async function idsShown(): Promise<string[]> {
  const answer = await answerRegion();
  return waitFor(() => {
    const ids = [...answer.querySelectorAll("[role=row]")]
      .map((row) => row.querySelector("[role=gridcell]")?.textContent ?? "")
      .filter((text) => /^\d/.test(text));
    if (ids.length === 0) throw new Error("No rows read yet.");
    return ids;
  });
}

/** The line under the table. */
export async function lineSays(pattern: RegExp): Promise<HTMLElement> {
  const answer = await answerRegion();
  return within(answer).findByText(pattern);
}

/** The grid's notice under its rows, once it shows: its words, and its button. */
export async function noticeShown(): Promise<{ words: string; button: HTMLElement | null }> {
  const answer = await answerRegion();
  return waitFor(() => {
    const notice = answer.querySelector<HTMLElement>(".hg-status");
    if (notice === null || notice.hidden) throw new Error("No notice yet.");
    const button = notice.querySelector("button");
    return {
      words: (notice.querySelector(".hg-status-text")?.textContent ?? "").trim(),
      button: button === null || button.hidden ? null : button,
    };
  });
}

/** The elements in `within` whose text matches, as the page shows them: announcements left out. */
export const shown = (inside: HTMLElement, pattern: RegExp): HTMLElement[] =>
  within(inside)
    .queryAllByText(pattern)
    .filter((element) => element.closest("[aria-live]") === null);

export function header(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>("[role=columnheader]")].find((element) =>
    element.textContent?.startsWith(name),
  );
  if (!found) throw new Error(`No header ${name}.`);
  return found;
}

export const press = (element: HTMLElement) => {
  const at = { button: 0, clientX: 10, clientY: 10 };
  fireEvent.pointerDown(element, at);
  fireEvent.pointerUp(element, at);
  fireEvent.click(element, at);
};
