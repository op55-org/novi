import { useBlocker, useRouter } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";

/**
 * Work kept in this browser tab while its page is left or its address
 * cannot hold it: a dashboard's draft while a question is built for it, a
 * question too large for its address. Kept in memory first (the app stays
 * loaded), and in session storage as well, so a reload finds it. Each
 * entry is JSON text with the time it was kept; what reads it back checks
 * it as any outside input.
 *
 * The store says where each thing was kept: in storage, where a reload
 * finds it, or in memory alone (storage full, or refused in a private
 * window), which a reload loses. It is bounded: what no page shows is
 * forgotten oldest first, by count and by size, before storage is full,
 * and when a write is refused anyway, the oldest stored are forgotten and
 * it is tried again once before memory alone holds it. What a page shows
 * (`show`) is never forgotten to make room. Whose the store is must be in
 * storage too: until it is, everything is in memory alone.
 *
 * It belongs to the person signed in: the session forgets it all when they
 * sign out or someone else signs in, and claims it for whoever it finds
 * signed in, so a tab restored with someone else's work forgets it too.
 * What it keeps is named in addresses with its `scope`, which the next
 * person's store does not share. One store per app: the router's context
 * carries it.
 */
export class KeptWork {
  /** What this page kept, and whether storage holds the same. */
  readonly #memory = new Map<string, { text: string; at: number; stored: boolean }>();
  /** What pages show now, by key: how many show it. */
  readonly #shown = new Map<string, number>();
  readonly #listeners = new Set<() => void>();
  readonly #prefix: string;
  readonly #limits: KeptLimits;

  constructor(prefix = "novi.", limits: KeptLimits = KEPT_LIMITS) {
    this.#prefix = prefix;
    this.#limits = limits;
  }

  /**
   * Makes the store `person`'s: what it holds for anyone else is forgotten
   * first. Called whenever the session learns whose things the page holds.
   */
  claim(person: string): void {
    const owner = this.#owner();
    if (owner?.person === person) {
      // They are signed in: nothing waits for them any more.
      if (owner.waiting !== undefined) this.put(OWNER, { person, scope: owner.scope });
      return;
    }
    this.clear();
    this.put(OWNER, { person, scope: newScope() });
  }

  /**
   * The session ended without the person's asking, and the pages have put
   * their unsaved work here: it waits for their next sign-in. `work` says
   * whether a page held unsaved work.
   */
  wait(work: boolean): void {
    const owner = this.#owner();
    if (typeof owner?.person !== "string") return;
    this.put(OWNER, { person: owner.person, scope: owner.scope, waiting: { work } });
  }

  /**
   * Whom the store waits for, and whether with unsaved work, while no one
   * is signed in: someone whose session ended without their signing out,
   * since signing out forgets the store. Null when it is no one's. Read
   * where no one is signed in (the sign-in page); a session that ended
   * before the page loaded (it expired while the tab was closed) is known,
   * but not whether a page held unsaved work then.
   */
  waiting(): { person: string; work: boolean } | null {
    const owner = this.#owner();
    if (typeof owner?.person !== "string") return null;
    return { person: owner.person, work: owner.waiting?.work === true };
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

  #owner(): Owner | undefined {
    const value = this.get(OWNER);
    if (typeof value !== "object" || value === null) return undefined;
    const { person, scope, waiting } = value as Record<string, unknown>;
    if (typeof scope !== "string" || (person !== null && typeof person !== "string")) {
      return undefined;
    }
    const work =
      typeof waiting === "object" && waiting !== null
        ? (waiting as Record<string, unknown>).work === true
        : undefined;
    return { person, scope, ...(work === undefined ? {} : { waiting: { work } }) };
  }

  /**
   * Keeps `value` under `key`, and says where: `storage`, where a reload
   * finds it, or `memory` alone, which a reload loses. A value that is not
   * JSON is kept nowhere (null).
   */
  put(key: string, value: unknown): KeptIn | null {
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch {
      return null;
    }
    if (typeof text !== "string") return null;
    const at = Date.now();
    const entry = { text, at, stored: false };
    this.#memory.set(key, entry);
    this.#makeRoom(key);
    const raw = JSON.stringify({ text, at });
    entry.stored =
      (key === OWNER || this.#ownerStored()) &&
      (this.#store(key, raw) || (this.#forgetStored(key, text.length) && this.#store(key, raw)));
    // A copy stored before is older than what memory holds now: a reload must not find it.
    if (!entry.stored) this.#unstore(key);
    // Whose the store is changes where nothing is kept, and may be put while a page draws.
    if (key !== OWNER) this.#changed();
    return entry.stored ? "storage" : "memory";
  }

  /**
   * Whether storage holds whose the store is, storing it now when only
   * memory does. A reload reads that first and forgets a store that is
   * nobody's, so nothing kept is safe from a reload until it is stored.
   */
  #ownerStored(): boolean {
    const owner = this.#memory.get(OWNER);
    if (!owner || owner.stored) return true;
    owner.stored = this.#store(OWNER, JSON.stringify({ text: owner.text, at: owner.at }));
    return owner.stored;
  }

  /** Where what is under `key` is kept; undefined when it is not. */
  where(key: string): KeptIn | undefined {
    const entry = this.#memory.get(key);
    if (entry) return entry.stored ? "storage" : "memory";
    return this.#raw(key) === null ? undefined : "storage";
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
    this.#unstore(key);
    this.#changed();
  }

  /** Forgets everything kept here, in memory and in session storage. */
  clear(): void {
    this.#memory.clear();
    for (const key of this.#storedKeys()) this.#unstore(key);
    this.#changed();
  }

  /**
   * A page shows what is under `key`: until the returned function is
   * called, it is never forgotten to make room for something else.
   */
  show(key: string): () => void {
    this.#shown.set(key, (this.#shown.get(key) ?? 0) + 1);
    let shown = true;
    return () => {
      if (!shown) return;
      shown = false;
      const count = (this.#shown.get(key) ?? 1) - 1;
      if (count > 0) this.#shown.set(key, count);
      else this.#shown.delete(key);
    };
  }

  /** Hears each change of what is kept, and where. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #changed(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  /**
   * Every kept thing, in memory or in storage, with when it was kept and
   * its size in characters.
   */
  #entries(): KeptEntry[] {
    const entries = [...this.#memory].map(([key, entry]) => ({
      key,
      at: entry.at,
      size: entry.text.length,
      stored: entry.stored,
    }));
    for (const key of this.#storedKeys()) {
      if (this.#memory.has(key)) continue;
      const raw = this.#raw(key) ?? "";
      entries.push({ key, at: keptAt(raw), size: raw.length, stored: true });
    }
    return entries;
  }

  /** What may be forgotten to make room for `except`: what no page shows, oldest first. */
  #forgettable(entries: readonly KeptEntry[], except: string): KeptEntry[] {
    return entries
      .filter((entry) => entry.key !== OWNER && entry.key !== except && !this.#shown.has(entry.key))
      .sort((a, b) => a.at - b.at);
  }

  /** Forgets the oldest of what no page shows until the store is within its limits. */
  #makeRoom(except: string): void {
    // Whose the store is is not work, and does not count.
    const entries = this.#entries().filter((entry) => entry.key !== OWNER);
    let count = entries.length;
    let size = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of this.#forgettable(entries, except)) {
      if (count <= this.#limits.entries && size <= this.#limits.characters) return;
      this.#memory.delete(entry.key);
      this.#unstore(entry.key);
      count -= 1;
      size -= entry.size;
    }
  }

  /**
   * Storage refused a write of `size` characters: forgets the oldest stored
   * things no page shows until as much is freed. Whether anything was.
   */
  #forgetStored(except: string, size: number): boolean {
    let freed = 0;
    for (const entry of this.#forgettable(this.#entries(), except)) {
      if (!entry.stored) continue;
      if (freed >= size) break;
      this.#memory.delete(entry.key);
      this.#unstore(entry.key);
      freed += entry.size;
    }
    return freed > 0;
  }

  /** Writes to storage; whether it took it. */
  #store(key: string, raw: string): boolean {
    try {
      sessionStorage.setItem(this.#prefix + key, raw);
      return true;
    } catch {
      return false;
    }
  }

  #unstore(key: string): void {
    try {
      sessionStorage.removeItem(this.#prefix + key);
    } catch {
      // Storage is off: nothing was stored.
    }
  }

  /** The keys storage holds for this store. */
  #storedKeys(): string[] {
    const keys: string[] = [];
    try {
      for (let index = 0; index < sessionStorage.length; index++) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(this.#prefix)) keys.push(key.slice(this.#prefix.length));
      }
    } catch {
      // Storage is off: only the memory holds anything.
    }
    return keys;
  }

  #raw(key: string): string | null {
    try {
      return sessionStorage.getItem(this.#prefix + key);
    } catch {
      return null;
    }
  }

  #stored(key: string): { text: string; at: number } | undefined {
    const raw = this.#raw(key);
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

/** Where something was kept: in storage, where a reload finds it, or in memory alone. */
export type KeptIn = "storage" | "memory";

/** A kept thing, as the store weighs what to forget. */
interface KeptEntry {
  key: string;
  /** When it was kept (`Date.now()`). */
  at: number;
  /** Its size in characters. */
  size: number;
  /** Whether storage holds it. */
  stored: boolean;
}

/** How much the store keeps at most, besides what pages show. */
export interface KeptLimits {
  /** Things kept. */
  entries: number;
  /** Characters of their JSON text, together. */
  characters: number;
}

/**
 * The store's limits. A question's draft is a few kilobytes and one is kept
 * for each step of its history; a dashboard's draft can reach the 1 MB a
 * dashboard may be. Browsers give a tab's session storage about 5 MB
 * (Firefox counts it in UTF-16, two bytes a character), so the store stays
 * under half of that by itself.
 */
export const KEPT_LIMITS: KeptLimits = { entries: 200, characters: 1_200_000 };

/** When a stored entry was kept: its `at`, the last property of its JSON. */
function keptAt(raw: string): number {
  const match = /"at":(\d+)\}$/.exec(raw);
  return match ? Number(match[1]) : 0;
}

/** Where the store records whose it is. */
const OWNER = "owner";

/** Whose the store is, and what waits for them. */
interface Owner {
  person: string | null;
  scope: string;
  /** Their session ended without their asking (`wait`), and whether a page held unsaved work. */
  waiting?: { work: boolean };
}

/** A random token of 64 bits, in base 36. */
function newScope(): string {
  const bytes = crypto.getRandomValues(new Uint32Array(2));
  return Array.from(bytes, (part) => part.toString(36)).join("");
}

/** The app's store of kept work. */
export function useKeptWork(): KeptWork {
  return useRouter().options.context.keep;
}

/**
 * Where each of `keys` is kept, for a page that shows them: none of them is
 * forgotten to make room while the page is there. Undefined for a key not
 * kept, or none given.
 */
export function useShownKept(keys: readonly (string | null)[]): (KeptIn | undefined)[] {
  const keep = useKeptWork();
  const shown = keys.filter((key): key is string => key !== null);
  const joined = shown.join("\u0000");
  useEffect(() => {
    const releases = joined === "" ? [] : joined.split("\u0000").map((key) => keep.show(key));
    return () => {
      for (const release of releases) release();
    };
  }, [keep, joined]);
  const where = useSyncExternalStore(keep.subscribe, () =>
    keys.map((key) => (key === null ? "-" : (keep.where(key) ?? "-"))).join(","),
  );
  if (keys.length === 0) return [];
  return where
    .split(",")
    .map((each) => (each === "storage" || each === "memory" ? each : undefined));
}

/**
 * For a page that shows kept work (`useShownKept`): while any of `keys` is
 * held in memory alone, leaving by a reload or by closing the tab asks
 * first, since either loses it; moving about in the app does not. Whether
 * any is, for the page to say so where its save buttons are.
 */
export function useUnkeptWork(keys: readonly (string | null)[]): boolean {
  const unkept = useShownKept(keys).includes("memory");
  useBlocker({ shouldBlockFn: () => false, disabled: !unkept, enableBeforeUnload: unkept });
  return unkept;
}
