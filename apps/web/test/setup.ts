import { cleanup, configure } from "@testing-library/react";
import * as React from "react";
import { afterEach } from "vitest";

// What a test waits for is found in milliseconds on a quiet machine; the
// wait is long so that a machine busy with other test runs fails nothing.
configure({
  asyncUtilTimeout: 30_000,
  // Text shown is told to screen readers a moment later by a region beside it (`ui/Told.tsx`).
  // Looked for by its words, it is the text shown; what is told is looked for by the region's role.
  defaultIgnore: "script, style, p[aria-hidden=true] + .visually-hidden[role]",
});

// React's development build keeps the stack each element was made at, for the owners its warnings
// name, up to 10,000 of them a second: a tenth of the whole suite's time, spent on stacks no test
// reads. Told that there are as many already, it keeps none.
const internals: unknown = Reflect.get(
  React,
  "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE",
);
if (typeof internals === "object" && internals !== null) {
  Object.defineProperty(internals, "recentlyCreatedOwnerStacks", {
    get: () => 10_000,
    set: () => {},
  });
}

// The SQL and formula editors' library puts its style sheet in the page for good, and the tests'
// DOM then tries each of its rules on every element a test looks for by its role or name. No test
// asks how an editor looks, so the sheet is taken out as it comes. (A test of what is built has no page.)
if (typeof document !== "undefined") {
  new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes])) {
      if (node instanceof HTMLStyleElement && node.textContent?.includes(".cm-")) node.remove();
    }
  }).observe(document.head, { childList: true });
}

afterEach(() => {
  cleanup();
});
