import { vi } from "vitest";

/**
 * A tab's session storage in memory that can refuse writes, as a browser
 * whose storage is full, or a private window, does. Stubbed in as the
 * global `sessionStorage` (`refusingStorage`), because happy-dom keeps the
 * methods of its own storage once they are first used, so a spy on them
 * may never be called.
 */
export class TestStorage implements Storage {
  readonly #items = new Map<string, string>();
  /** While true, every write throws a quota error. */
  full = false;
  /** Writes refused so far. */
  refused = 0;

  get length(): number {
    return this.#items.size;
  }

  key(index: number): string | null {
    return [...this.#items.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.full) {
      this.refused++;
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    }
    this.#items.set(key, String(value));
  }

  removeItem(key: string): void {
    this.#items.delete(key);
  }

  clear(): void {
    this.#items.clear();
  }

  [name: string]: unknown;
}

/**
 * Puts a `TestStorage` in place of the tab's session storage until the
 * test's globals are put back (`vi.unstubAllGlobals`).
 */
export function refusingStorage(full = true): TestStorage {
  const storage = new TestStorage();
  storage.full = full;
  vi.stubGlobal("sessionStorage", storage);
  return storage;
}
