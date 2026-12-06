import { useRouter } from "@tanstack/react-router";

/**
 * Work kept in this browser tab while its page is left or its address
 * cannot hold it: a dashboard's draft while a question is built for it, a
 * question too large for its address. Kept in memory first (the app stays
 * loaded), and in session storage as well, so a reload finds it. Each
 * entry is JSON text with the time it was kept; what reads it back checks
 * it as any outside input.
 *
 * It belongs to the person signed in: the session forgets it all when they
 * sign out or someone else signs in. One store per app: the router's
 * context carries it.
 */
export class KeptWork {
  readonly #memory = new Map<string, { text: string; at: number }>();
  readonly #prefix: string;

  constructor(prefix = "novi.") {
    this.#prefix = prefix;
  }

  /**
   * Keeps `value` under `key`. Whether it was kept anywhere: in memory, in
   * session storage, or both. A value that is not JSON is kept nowhere.
   */
  put(key: string, value: unknown): boolean {
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch {
      return false;
    }
    if (typeof text !== "string") return false;
    const at = Date.now();
    this.#memory.set(key, { text, at });
    try {
      sessionStorage.setItem(this.#prefix + key, JSON.stringify({ text, at }));
    } catch {
      // Storage full or off: the memory's copy serves until the tab is reloaded.
    }
    return true;
  }

  /** What is kept under `key`, parsed, when it was kept within `maxAge` milliseconds. */
  get(key: string, maxAge = Number.POSITIVE_INFINITY): unknown {
    const entry = this.#memory.get(key) ?? this.#stored(key);
    if (!entry || Date.now() - entry.at > maxAge) return undefined;
    try {
      return JSON.parse(entry.text);
    } catch {
      return undefined;
    }
  }

  /** Forgets what is kept under `key`. */
  remove(key: string): void {
    this.#memory.delete(key);
    try {
      sessionStorage.removeItem(this.#prefix + key);
    } catch {
      // Nothing was stored.
    }
  }

  /** Forgets everything kept here, in memory and in session storage. */
  clear(): void {
    this.#memory.clear();
    try {
      const keys: string[] = [];
      for (let index = 0; index < sessionStorage.length; index++) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(this.#prefix)) keys.push(key);
      }
      for (const key of keys) sessionStorage.removeItem(key);
    } catch {
      // Storage is off: only the memory held anything.
    }
  }

  #stored(key: string): { text: string; at: number } | undefined {
    let raw: string | null;
    try {
      raw = sessionStorage.getItem(this.#prefix + key);
    } catch {
      return undefined;
    }
    if (raw === null) return undefined;
    try {
      const entry: unknown = JSON.parse(raw);
      if (typeof entry !== "object" || entry === null) return undefined;
      const { text, at } = entry as Record<string, unknown>;
      return typeof text === "string" && typeof at === "number" ? { text, at } : undefined;
    } catch {
      return undefined;
    }
  }
}

/** The app's store of kept work. */
export function useKeptWork(): KeptWork {
  return useRouter().options.context.keep;
}
