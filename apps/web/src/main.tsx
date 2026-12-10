import "./noEval.ts";
import "@fontsource-variable/atkinson-hyperlegible-next";
import "@fontsource-variable/atkinson-hyperlegible-mono";
import "./ui/tokens.css";
import "./ui/base.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import { adoptStyleNonce } from "./ui/styleNonce.ts";

adoptStyleNonce(document);

const root = document.getElementById("root");
if (!root) throw new Error("The page has no #root element to draw the app in.");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
