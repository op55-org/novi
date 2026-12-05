import "./Kbd.css";
import { cx } from "./cx.ts";

/** Whether this is a Mac, whose shortcuts use ⌘ where others use Ctrl. */
export function isMac(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
  );
}

/** A shortcut with the platform's modifier: `shortcut("K")` is "⌘K" on a Mac and "Ctrl K" elsewhere. */
export function shortcut(key: string): string {
  return isMac() ? `⌘${key}` : `Ctrl ${key}`;
}

/** A key or a shortcut, as printed on the keyboard. */
export function Kbd({ children, className }: { children: string; className?: string }) {
  return <kbd className={cx("ui-kbd", className)}>{children}</kbd>;
}
