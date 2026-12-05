import "./Avatar.css";
import { cx } from "./cx.ts";

/** Up to two initials from a name: "Ana Kovač" is "AK", "ana@example.com" is "A". */
export function initials(name: string): string {
  const words = name
    .replace(/@.*$/, "")
    .split(/[\s._-]+/)
    .filter((word) => word.length > 0);
  const first = words[0]?.[0] ?? "?";
  const last = words.length > 1 ? (words[words.length - 1]?.[0] ?? "") : "";
  return (first + last).toLocaleUpperCase();
}

export interface AvatarProps {
  name: string;
  size?: "small" | "default" | "large";
  className?: string;
}

/**
 * A person, as their initials. It is decoration beside their name, so it is
 * hidden from assistive technology; never show it without the name nearby.
 */
export function Avatar({ name, size = "default", className }: AvatarProps) {
  return (
    <span className={cx("ui-avatar", className)} data-size={size} aria-hidden>
      {initials(name)}
    </span>
  );
}
