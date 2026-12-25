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

  it("breaks anywhere in a choice's name and what is said of it", () => {
    worn = wearStyles("ui/base.css", "ui/floating.css");
    render(
      <div className="ui-item">
        <span className="ui-item__label">
          {`Choice ${RUN}`}
          <span className="ui-item__description">{`About ${RUN}`}</span>
        </span>
      </div>,
    );
    expect(breaks(screen.getByText(`About ${RUN}`))).toBe("anywhere");
    expect(breaks(screen.getByText(`Choice ${RUN}`))).toBe("anywhere");
  });

  it("wraps in a dashboard's name", () => {
    worn = wearStyles("ui/base.css", "features/dashboards/dashboard.css");
    render(<h1 className="dash__name">{RUN}</h1>);
    const name = getComputedStyle(screen.getByRole("heading"));
    expect(name.getPropertyValue("overflow-wrap")).toBe("anywhere");
    expect(name.getPropertyValue("white-space")).not.toBe("nowrap");
  });

  // What is laid out in one column is as wide as the longest run in it, unless the column may be
  // narrower: the `long-text` walkthrough measures the pages.
  it.each([
    ["the choices of a list", "question-choices", "features/questions/questions.css"],
    ["a dashboard", "dash", "features/dashboards/dashboard.css"],
  ])("does not widen the column of %s", (_what, className, stylesheet) => {
    worn = wearStyles(stylesheet);
    render(<div className={className} data-testid="column" />);
    expect(
      getComputedStyle(screen.getByTestId("column")).getPropertyValue("grid-template-columns"),
    ).toBe("minmax(0, 1fr)");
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
