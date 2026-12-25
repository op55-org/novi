import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PageHeader } from "../../src/ui/PageHeader.tsx";
import { Sentence } from "../../src/ui/Phrase.tsx";
import { sourceFiles, styleOf, wearStyles } from "../styles.ts";

/**
 * Text a person wrote (a name, a description, a value in a sentence) may be
 * one long run of letters. Shown to be read, it breaks anywhere rather than
 * widen the page. `anywhere` lets the cell it is in be narrower than the
 * run too, which `break-word` does not.
 */

const RUN = "A".repeat(600);
let worn: HTMLStyleElement | null = null;

afterEach(() => {
  worn?.remove();
  worn = null;
});

const breaks = (element: Element) => getComputedStyle(element).getPropertyValue("overflow-wrap");

describe("text to be read", () => {
  it("breaks anywhere, in a heading, a paragraph, and a sentence", () => {
    worn = wearStyles("ui/base.css", "ui/PageHeader.css", "ui/Phrase.css");
    render(
      <>
        <PageHeader title={`Title ${RUN}`} description={`Description ${RUN}`} />
        <h2>{`Section ${RUN}`}</h2>
        <h3>{`Part ${RUN}`}</h3>
        <p>{`Paragraph ${RUN}`}</p>
        <Sentence>{`Sentence ${RUN}`}</Sentence>
        <Sentence as="div">{`Block ${RUN}`}</Sentence>
      </>,
    );
    const found = ["Title", "Description", "Section", "Part", "Paragraph", "Sentence", "Block"];
    expect(found.map((word) => [word, breaks(screen.getByText(`${word} ${RUN}`))])).toEqual(
      found.map((word) => [word, "anywhere"]),
    );
  });

  it("is given no other rule by any stylesheet", () => {
    const others = sourceFiles(".css").flatMap((path) =>
      [...styleOf(path).matchAll(/overflow-wrap: ?([\w-]+)/g)].flatMap(([, value]) =>
        value === "anywhere" ? [] : [`${path}: ${value}`],
      ),
    );
    expect(others).toEqual([]);
  });
});
