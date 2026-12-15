import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { users } from "../db/schema.ts";

/** Authentication and provider assertions are bound to the address they observed. */
export async function confirmDeliveryAddress(db: Executor, id: string, email: string | null) {
  if (!email) return;
  await db
    .update(users)
    .set({ deliveryConfirmed: true })
    .where(and(eq(users.id, id), eq(users.email, email), eq(users.emailVerified, true)));
}

/** An administrator may reserve an address for sign-in before its user has used it. */
export function deliveryAddress(
  user: Pick<typeof users.$inferSelect, "active" | "email" | "deliveryConfirmed" | "emailVerified">,
) {
  return user.active && user.emailVerified && user.deliveryConfirmed ? user.email : null;
}
