import "../../noEval.ts";
import "@fontsource-variable/atkinson-hyperlegible-next";
import "../../ui/tokens.css";
import "../../ui/base.css";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationRegistry,
} from "@novi/viz";
import { createRoot } from "react-dom/client";
import { adoptStyleNonce } from "../../ui/styleNonce.ts";
import { PublicView } from "./PublicView.tsx";

/** What a build's public pages offer beyond Novi's own. */
export interface StartPublicPageOptions {
  /** The visualizations its cards are drawn with; the built-in ones by default. */
  visualizations?: VisualizationRegistry | undefined;
}

/**
 * Starts the page a public link opens in the page's `#root`: what
 * `public.html` runs. A build with charts of its own passes them here as it
 * does to `startApp`.
 */
export function startPublicPage(options: StartPublicPageOptions = {}): void {
  adoptStyleNonce(document);
  const element = document.getElementById("root");
  if (!element) throw new Error("Missing page root.");
  const root = createRoot(element);
  const visualizations =
    options.visualizations ?? createVisualizationRegistry(builtinVisualizations());
  let visit = 0;
  function open() {
    const fragment = window.location.hash.slice(1);
    root.render(<PublicView key={++visit} token={fragment} visualizations={visualizations} />);
  }
  window.addEventListener("hashchange", open);
  open();
}
