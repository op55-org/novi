import { type DataGrant, EVERYONE_GROUP_ID } from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { screen } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import { FakePeopleNovi } from "./fake.ts";

type User = ReturnType<typeof userEvent.setup>;

/** Chooses an option of a select or combobox, opened by the control named. */
export async function choose(user: User, control: string, option: string | RegExp) {
  await user.click(screen.getByRole("combobox", { name: control }));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** A warehouse with orders and customers; Everyone sees saved questions, Support some customers. */
export function warehouse() {
  const api = new FakePeopleNovi();
  const analysts = api.group("Analysts");
  const support = api.group("Support");
  const source = api.addSource("Warehouse", [
    ["orders", "id:integer", "status:string"],
    ["customers", "id:integer", "country:string"],
  ]);
  const customers = api.tableId(source.id, "customers");
  const orders = api.tableId(source.id, "orders");
  const held = api.dataGrants.get(source.id);
  if (!held) throw new Error("No grants");
  held.grants = [
    {
      groupId: EVERYONE_GROUP_ID,
      datasourceId: source.id,
      scope: { kind: "source" },
      level: "view",
    },
    {
      groupId: EVERYONE_GROUP_ID,
      datasourceId: source.id,
      scope: { kind: "table", tableId: customers },
      level: "none",
    },
    {
      groupId: support.id,
      datasourceId: source.id,
      scope: { kind: "table", tableId: customers },
      level: "view",
    },
  ];
  return { api, analysts, support, source, customers, orders };
}

export const grantsSent = (api: FakePeopleNovi) =>
  (api.callsTo("PUT", /^\/api\/v1\/permissions\/data\//).at(-1)?.body?.grants ?? []) as DataGrant[];

/** Fiber links and React's own bookkeeping, which lead out of what a component holds. */
const NOT_HELD = new Set(["return", "child", "sibling", "alternate", "stateNode", "_owner"]);

/** Whether `value`, or anything it holds, is or contains the text `secret`. */
function holds(value: unknown, secret: string, seen: WeakSet<object>, depth = 0): boolean {
  if (typeof value === "string") return value.includes(secret);
  if (value === null || typeof value !== "object" || depth > 12) return false;
  if (value instanceof Node || seen.has(value)) return false;
  seen.add(value);
  const entries =
    value instanceof Map
      ? [...value.entries()].flat()
      : Object.entries(value)
          .filter(([key]) => !NOT_HELD.has(key) && !key.startsWith("_debug"))
          .map(([, inner]) => inner);
  return entries.some((inner) => holds(inner, secret, seen, depth + 1));
}

interface Fiber {
  memoizedState: unknown;
  memoizedProps: unknown;
  child: Fiber | null;
  sibling: Fiber | null;
  type: unknown;
}

/**
 * Where the page still holds `secret`: the document, the query and mutation
 * caches, or the state and props of anything rendered. Empty when nowhere.
 */
export function whereHeld(container: HTMLElement, queryClient: QueryClient, secret: string) {
  const where: string[] = [];
  const seen = new WeakSet<object>();
  if (document.documentElement.outerHTML.includes(secret)) where.push("the document");
  for (const query of queryClient.getQueryCache().getAll()) {
    if (holds(query.state, secret, seen)) where.push(`the query ${JSON.stringify(query.queryKey)}`);
  }
  for (const mutation of queryClient.getMutationCache().getAll()) {
    if (holds(mutation.state, secret, seen)) where.push("a mutation's result");
  }
  const rootKey = Object.keys(container).find((key) => key.startsWith("__reactContainer$"));
  const root = rootKey ? (container as unknown as Record<string, Fiber>)[rootKey] : undefined;
  if (!root) throw new Error("The page is not rendered by React.");
  const visit = (fiber: Fiber | null) => {
    for (let at = fiber; at; at = at.sibling) {
      if (holds(at.memoizedState, secret, seen) || holds(at.memoizedProps, secret, seen)) {
        const type = at.type as { name?: string } | string | null;
        where.push(`what ${typeof type === "string" ? type : (type?.name ?? "a component")} holds`);
      }
      visit(at.child);
    }
  };
  visit(root);
  return where;
}
