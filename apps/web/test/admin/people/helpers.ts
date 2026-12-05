import { type DataGrant, EVERYONE_GROUP_ID } from "@novi/core";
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
