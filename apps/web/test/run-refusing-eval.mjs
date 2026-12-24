// Runs the script of a built page in a page of happy-dom's where making
// code from text is refused, as the server's content security policy
// refuses it (`script-src 'self'`), and counts the tries. The page is
// empty, so the script ends where it looks for the element to draw in,
// once everything it imports has run. Prints both as JSON.
//
//   node test/run-refusing-eval.mjs <script>

import { pathToFileURL } from "node:url";
import { Window } from "happy-dom";

const page = new Window({ url: "http://localhost/" });
for (let from = page; from !== null; from = Object.getPrototypeOf(from)) {
  for (const name of Object.getOwnPropertyNames(from)) {
    if (name in globalThis) continue;
    Object.defineProperty(globalThis, name, { get: () => page[name], configurable: true });
  }
}
globalThis.window = page;

let tries = 0;
const refuse = () => {
  tries++;
  throw new EvalError("Making code from text is refused.");
};
globalThis.Function = new Proxy(Function, { construct: refuse, apply: refuse });

let ended = "";
try {
  await import(pathToFileURL(process.argv[2]).href);
} catch (error) {
  ended = error instanceof Error ? error.message : String(error);
}
process.stdout.write(`${JSON.stringify({ tries, ended })}\n`, () => process.exit(0));
