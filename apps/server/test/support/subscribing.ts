import { subscriptionRoutes as routes, type SubscriptionSpec } from "@novi/core";
import type { TestClient } from "./server.ts";

/** What the editor saves with: the definition, and what its preview just said saving it leads to. */
export async function confirmed(
  who: TestClient,
  edit: { id: string; revision: number } | null,
  spec: SubscriptionSpec,
) {
  const { nextAt, due } = await who.ok(routes.preview, {
    body: { schedule: spec.schedule, edit: edit?.id ?? null },
  });
  return { body: { edit, spec, expected: { nextAt, due } } };
}
