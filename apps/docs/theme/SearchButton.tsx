import { IconSearch, type SearchButtonProps, SvgWrapper } from "@rspress/core/theme-original";
import { useEffect, useState } from "react";

/** Opens the search: its words beside it where there is room, an icon on a phone. */
export function SearchButton({ setFocused }: SearchButtonProps) {
  // Known only in the browser: the page is written without it.
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => setKey(/Mac|iPhone|iPad/i.test(navigator.userAgent) ? "⌘ K" : "Ctrl K"), []);
  return (
    <button type="button" className="docs-search" onClick={() => setFocused(true)}>
      <SvgWrapper icon={IconSearch} aria-hidden="true" />
      <span className="docs-search__word">Search</span>
      <span className="docs-search__key" aria-hidden="true">
        {key}
      </span>
    </button>
  );
}
