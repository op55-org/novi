import { getNonce } from "get-nonce";
import { describe, expect, it } from "vitest";
import { adoptStyleNonce, styleNonce } from "../src/ui/styleNonce.ts";

/** A page as the server sends it, its nonce in the meta tag Vite's build adds. */
function page(nonce: string | null): Document {
  const doc = document.implementation.createHTMLDocument("Novi");
  if (nonce !== null) {
    const meta = doc.createElement("meta");
    meta.setAttribute("property", "csp-nonce");
    meta.setAttribute("nonce", nonce);
    doc.head.append(meta);
  }
  return doc;
}

describe("the page's style nonce", () => {
  it("is read from the page and given to the scroll lock", () => {
    adoptStyleNonce(page("q1W2e3R4t5Y6u7I8o9P0aA=="));
    expect(styleNonce()).toBe("q1W2e3R4t5Y6u7I8o9P0aA==");
    expect(getNonce()).toBe("q1W2e3R4t5Y6u7I8o9P0aA==");
  });

  it("is undefined on a page that carries none", () => {
    const doc = page(null);
    adoptStyleNonce(doc);
    expect(styleNonce()).toBeUndefined();
    expect(doc.createElement("style").nonce ?? "").toBe("");
  });

  it("is carried by each style element the page's scripts make, and by nothing else", () => {
    const doc = page("q1W2e3R4t5Y6u7I8o9P0aA==");
    adoptStyleNonce(doc);
    // As Herceg's grid makes its stylesheet: from the document of its container.
    const container = doc.createElement("div");
    doc.body.append(container);
    const style = container.ownerDocument.createElement("style");
    expect(style.nonce).toBe("q1W2e3R4t5Y6u7I8o9P0aA==");
    expect(container.nonce ?? "").toBe("");
    // A style that arrives as markup was not made by a script, and gets none.
    container.innerHTML = "<style>p { color: red }</style>";
    expect(container.querySelector("style")?.nonce ?? "").toBe("");
  });
});
