import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";

/** How a press on a Copy went: on its way still, on the clipboard, or refused by the browser. */
type Outcome = "asking" | "copied" | "refused";

interface Copying {
  /** The press made last: of which control, and how it went. */
  last: { control: string; attempt: number; outcome: Outcome } | null;
  press: (control: string) => number;
  finish: (attempt: number, outcome: Outcome) => void;
}

const LastCopied = createContext<Copying | null>(null);

/**
 * Holds how the last press on a Copy inside it went. There is one
 * clipboard, so one control at most says "Copied", and a press that ends
 * after another was made, of the same control too, says nothing. It knows
 * the control and never what was copied: an address can be a secret.
 */
export function OneCopied({ children }: { children: ReactNode }) {
  const [last, setLast] = useState<Copying["last"]>(null);
  const attempts = useRef(0);
  const press = useCallback((control: string) => {
    attempts.current += 1;
    setLast({ control, attempt: attempts.current, outcome: "asking" });
    return attempts.current;
  }, []);
  const finish = useCallback(
    (attempt: number, outcome: Outcome) =>
      setLast((now) => (now?.attempt === attempt ? { ...now, outcome } : now)),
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
    /** How its last press went; null where it was not the last pressed. */
    outcome: own ? last.outcome : null,
    /** Whether another control was pressed since: what this one still waits for is not wanted. */
    passed: last !== null && !own,
    /** Says that it was pressed, and gives what `finish` tells the press by. */
    press: useCallback(() => press(control), [press, control]),
    finish,
  };
}
