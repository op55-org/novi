import { checkScope } from "./scope.ts";
import type { SyncedKind } from "./types.ts";

/** The kinds of synced source a server offers. An instance, so tests and builds can make their own. */
export interface SyncedKindRegistry {
  /**
   * Adds a kind under its id; throws when the id is taken or the kind's
   * scope does not follow its form (`checkScope`), both programming errors.
   */
  register(kind: SyncedKind): void;
  get(id: string): SyncedKind | undefined;
  list(): SyncedKind[];
}

export function createSyncedKindRegistry(kinds: readonly SyncedKind[] = []): SyncedKindRegistry {
  const byId = new Map<string, SyncedKind>();
  const registry: SyncedKindRegistry = {
    register(kind) {
      if (byId.has(kind.id)) {
        throw new Error(`A synced source kind with the id "${kind.id}" is already registered.`);
      }
      checkScope(kind);
      byId.set(kind.id, kind);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
  };
  for (const kind of kinds) registry.register(kind);
  return registry;
}
