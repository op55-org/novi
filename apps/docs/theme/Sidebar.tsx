import { useActiveMatcher, useSidebar } from "@rspress/core/runtime";
import { Link } from "@rspress/core/theme-original";
import { useEffect, useRef } from "react";
import { keepDrawer } from "./drawer.ts";

/** The site's pages by who reads them; the group of the page being read is open. On a phone they are a drawer. */
export function Sidebar() {
  const groups = useSidebar();
  const isHere = useActiveMatcher();
  const pages = useRef<HTMLElement>(null);
  useEffect(() => (pages.current === null ? undefined : keepDrawer(pages.current)), []);
  return (
    <nav aria-label="Pages" className="docs-pages" ref={pages}>
      {groups.map((group) => {
        if (!("items" in group)) return null;
        const links = group.items.flatMap((item) =>
          "link" in item && item.link !== undefined && "text" in item
            ? [{ to: item.link, words: item.text, here: isHere(item.link) }]
            : [],
        );
        return (
          <details
            key={group.text}
            className="docs-pages__group"
            open={!group.collapsed || links.some((link) => link.here)}
          >
            <summary>{group.text}</summary>
            <ul>
              {links.map((link) => (
                <li key={link.to}>
                  <Link href={link.to} aria-current={link.here ? "page" : undefined}>
                    {link.words}
                  </Link>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </nav>
  );
}
