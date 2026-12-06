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
 * sign out or someone else signs in, and claims it for whoever it finds
 * signed in, so a tab restored with someone else's work forgets it too.
 * What it keeps is named in addresses with its `scope`, which the next
 * person's store does not share. One store per app: the router's context
 * carries it.
 */
export class KeptWork {
  readonly #memory = new Map<string, { text: string; at: number }>();
  readonly #prefix: string;

  constructor(prefix = "novi.") {
    this.#prefix = prefix;
  }

  /**
   * Makes the store `person`'s: what it holds for anyone else is forgotten
   * first. Called whenever the session learns whose things the page holds.
   */
  claim(person: string): void {
    const owner = this.#owner();
    if (owner?.person === person) return;
    this.clear();
    this.put(OWNER, { person, scope: newScope() });
  }

  /**
   * A token for addresses that name what is kept here: random, made when
   * the store is claimed, and forgotten with everything else. An address
   * of another session's carries another, which tells the page the work it
   * names is not this session's, without anything that would let anyone
   * read it.
   */
  scope(): string {
    const owner = this.#owner();
    if (owner) return owner.scope;
    const scope = newScope();
    this.put(OWNER, { person: null, scope });
    return scope;
  }

  #owner(): { person: string | null; scope: string } | undefined {
    const value = this.get(OWNER);
    if (typeof value !== "object" || value === null) return undefined;
    const { person, scope } = value as Record<string, unknown>;
    if (typeof scope !== "string" || (person !== null && typeof person !== "string")) {
      return undefined;
    }
    return { person, scope };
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

/** Where the store records whose it is. */
const OWNER = "owner";

/** A random token of 64 bits, in base 36. */
function newScope(): string {
  const bytes = crypto.getRandomValues(new Uint32Array(2));
  return Array.from(bytes, (part) => part.toString(36)).join("");
}

/** The app's store of kept work. */
export function useKeptWork(): KeptWork {
  return useRouter().options.context.keep;
}
