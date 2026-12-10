import { getNonce } from "get-nonce";
import { describe, expect, it } from "vitest";
import { adoptStyleNonce, styleNonce } from "../src/ui/styleNonce.ts";

/** A page as the server sends it, its nonce in the meta tag the server fills. */
function page(nonce: string | null): Document {
  const doc = document.implementation.createHTMLDocument("Novi");
  if (nonce !== null) {
    const meta = doc.createElement("meta");
    meta.setAttribute("name", "novi-style-nonce");
    meta.setAttribute("nonce", nonce);
    doc.head.append(meta);
  }
  return doc;
}

describe("the page's style nonce", () => {
  it("is read from the page and given to the scroll lock and to react-draggable", () => {
    adoptStyleNonce(page("q1W2e3R4t5Y6u7I8o9P0aA=="));
    expect(styleNonce()).toBe("q1W2e3R4t5Y6u7I8o9P0aA==");
    expect(getNonce()).toBe("q1W2e3R4t5Y6u7I8o9P0aA==");
    // react-draggable reads webpack's global, as the dashboard editor's cards are dragged.
    expect((globalThis as { __webpack_nonce__?: string }).__webpack_nonce__).toBe(
      "q1W2e3R4t5Y6u7I8o9P0aA==",
    );
  });

  it("is undefined on a page that carries none", () => {
    adoptStyleNonce(page(null));
    expect(styleNonce()).toBeUndefined();
  });

  it("leaves the page's own way of making elements alone", () => {
    const doc = page("q1W2e3R4t5Y6u7I8o9P0aA==");
    adoptStyleNonce(doc);
    expect(Object.hasOwn(doc, "createElement")).toBe(false);
    expect(doc.createElement("style").nonce ?? "").toBe("");
  });
});
