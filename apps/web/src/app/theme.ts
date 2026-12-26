import { useSyncExternalStore } from "react";

/**
 * The theme a person chose: light, dark, or the system's. Kept in local
 * storage, and applied before the first paint by `public/first.js`, which
 * reads the same key.
 */
export type ThemePreference = "light" | "dark" | "system";

const KEY = "novi.theme";
const listeners = new Set<() => void>();

function read(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

/** Puts a preference on the page: `data-theme` on the root element, or none to follow the system. */
function apply(preference: ThemePreference): void {
  const root = document.documentElement;
  if (preference === "system") delete root.dataset.theme;
  else root.dataset.theme = preference;
}

/** Chooses a theme for this browser. */
export function setThemePreference(preference: ThemePreference): void {
  try {
    if (preference === "system") window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, preference);
  } catch {
    // Storage may be unavailable; the choice still applies to this page.
  }
  apply(preference);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // A choice made in another tab applies here too.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY) return;
    apply(read());
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** The theme preference, and a function to change it. */
export function useThemePreference(): [ThemePreference, (preference: ThemePreference) => void] {
  const preference = useSyncExternalStore(subscribe, read, () => "system" as const);
  return [preference, setThemePreference];
}
