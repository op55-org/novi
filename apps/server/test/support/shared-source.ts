import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { servers, sourceShares } from "../../src/db/schema.ts";
import type { Cluster } from "./cluster.ts";
import { inRounds, opening } from "./waiting.ts";

/** A statement that waits at the source until its gate opens; once the test is done, none waits. */
export function gated(on: Cluster) {
  const gates = new Map<string, ReturnType<typeof opening>>();
  let open = false;
  on.source.hold = (text) => {
    if (open) return null;
    const gate = opening();
    gates.set(text, gate);
    return gate.promise;
  };
  return {
    open: (text: string) => gates.get(text)?.open(),
    openAll() {
      open = true;
      for (const gate of gates.values()) gate.open();
    },
  };
}

/** The rows of `source_shares`, as the other servers read them. */
export async function shares(on: Cluster) {
  return on.db
    .select({ server: sourceShares.serverId, held: sourceShares.held, wanted: sourceShares.wanted })
    .from(sourceShares)
    .where(eq(sourceShares.workClass, "question"));
}

/**
 * Waits until every server's heartbeat has renewed its row `times` over
 * from now on, as the database has it: each time both when it was seen and
 * when it lapses are later. Then every server counts itself current.
 */
export async function renewedBy(on: Cluster, times: number): Promise<void> {
  const rows = async () => {
    const read = await on.db
      .select({ id: servers.id, seenAt: servers.seenAt, expiresAt: servers.expiresAt })
      .from(servers);
    return new Map(read.map((row) => [row.id, row]));
  };
  const ids = on.servers.map(({ novi }) => novi.services.membership?.id ?? "");
  let last = await rows();
  for (let time = 1; time <= times; time++) {
    last = await inRounds(
      rows,
      (now) =>
        ids.every((id) => {
          const [before, after] = [last.get(id), now.get(id)];
          return (
            before !== undefined &&
            after !== undefined &&
            after.seenAt > before.seenAt &&
            after.expiresAt > before.expiresAt
          );
        }),
      `every server's heartbeat number ${time}`,
    );
  }
  expect(on.servers.map(({ novi }) => novi.services.membership?.current)).toEqual(
    ids.map(() => true),
  );
}
