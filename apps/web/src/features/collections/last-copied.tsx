import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";

interface Copying {
  /** The control pressed last, and whether what it copies is on the clipboard yet. */
  last: { control: string; done: boolean } | null;
  press: (control: string) => void;
  finish: (control: string) => void;
}

const LastCopied = createContext<Copying | null>(null);

/**
 * Holds which control inside it was the last to copy. There is one
 * clipboard, so one control at most says "Copied". It knows the control and
 * never what was copied: an address can be a secret.
 */
export function OneCopied({ children }: { children: ReactNode }) {
  const [last, setLast] = useState<Copying["last"]>(null);
  const press = useCallback((control: string) => setLast({ control, done: false }), []);
  // One that ends after another was pressed says nothing.
  const finish = useCallback(
    (control: string) =>
      setLast((now) => (now?.control === control ? { control, done: true } : now)),
    [],
  );
  const value = useMemo(() => ({ last, press, finish }), [last, press, finish]);
  return <LastCopied.Provider value={value}>{children}</LastCopied.Provider>;
}

/** How one control copies, inside `OneCopied`. */
export function useCopied(control: string) {
  const copying = useContext(LastCopied);
  if (!copying) throw new Error("Nothing holds what was copied last.");
  const { last, press, finish } = copying;
  const own = last?.control === control;
  return {
    /** Whether what it copied is the last thing copied. */
    copied: own && last.done,
    /** Whether another control was pressed since: what this one still waits for is not wanted. */
    passed: last !== null && !own,
    press: useCallback(() => press(control), [press, control]),
    finish: useCallback(() => finish(control), [finish, control]),
  };
}
