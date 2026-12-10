import type { MatcherFunction } from "@testing-library/react";

/**
 * Matches the toast that says `text`: alone, or as one of the confirmations
 * that arrived together and are said in one toast ("Renamed. Saved").
 */
export const toastSaying =
  (text: string): MatcherFunction =>
  (_content, element) =>
    element?.classList.contains("ui-toast__title") === true &&
    (element.textContent ?? "").split(". ").includes(text);
