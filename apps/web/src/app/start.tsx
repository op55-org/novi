import "../noEval.ts";
import "@fontsource-variable/atkinson-hyperlegible-next";
import "@fontsource-variable/atkinson-hyperlegible-mono";
import "../ui/tokens.css";
import "../ui/base.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { adoptStyleNonce } from "../ui/styleNonce.ts";
import { App } from "./App.tsx";
import { createNoviApp, type NoviAppOptions } from "./create.tsx";

/** What a build's app offers beyond Novi's own. */
export type StartAppOptions = Pick<NoviAppOptions, "visualizations" | "functions">;

/**
 * Starts the app in the page's `#root`: what `index.html` runs. A build with
 * charts or functions of its own has an entry of its own that passes them
 * (docs/extending.md, "A build of one's own").
 */
export function startApp(options: StartAppOptions = {}): void {
  adoptStyleNonce(document);
  const root = document.getElementById("root");
  if (!root) throw new Error("The page has no #root element to draw the app in.");
  createRoot(root).render(
    <StrictMode>
      <App app={createNoviApp(options)} />
    </StrictMode>,
  );
}
