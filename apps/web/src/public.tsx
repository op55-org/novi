import "./noEval.ts";
import "@fontsource-variable/atkinson-hyperlegible-next";
import "./ui/tokens.css";
import "./ui/base.css";
import { PublicView } from "./features/public/PublicView.tsx";
import { publicRoot } from "./features/public/root.ts";
import { adoptStyleNonce } from "./ui/styleNonce.ts";

adoptStyleNonce(document);
const element = document.getElementById("root");
if (!element) throw new Error("Missing page root.");
const root = publicRoot(element);
let visit = 0;
function open() {
  const fragment = window.location.hash.slice(1);
  root.render(<PublicView key={++visit} token={fragment} />);
}
window.addEventListener("hashchange", open);
open();
