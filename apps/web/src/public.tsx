import "./noEval.ts";
import "@fontsource-variable/atkinson-hyperlegible-next";
import "./ui/tokens.css";
import "./ui/base.css";
import { createRoot } from "react-dom/client";
import { PublicView } from "./features/public/PublicView.tsx";
import { adoptStyleNonce } from "./ui/styleNonce.ts";

adoptStyleNonce(document);
const element = document.getElementById("root");
if (!element) throw new Error("Missing page root.");
const root = createRoot(element);
let visit = 0;
function open() {
  const fragment = window.location.hash.slice(1);
  root.render(<PublicView key={++visit} token={fragment} />);
}
window.addEventListener("hashchange", open);
open();
