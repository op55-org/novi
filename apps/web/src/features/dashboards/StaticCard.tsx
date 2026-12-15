import type { CardInput } from "@novi/core";
import { Markdown } from "../../ui/index.ts";
import { CardLink } from "./CardLink.tsx";

/** A read-only text, heading or link card. No HTML or images come from its author. */
export function StaticCard({ card }: { card: Exclude<CardInput, { kind: "question" }> }) {
  switch (card.kind) {
    case "heading":
      return <h2 className="dash-card__heading">{card.text}</h2>;
    case "link":
      return (
        <div className="dash-card__link">
          <CardLink url={card.url} title={card.title} />
        </div>
      );
    case "text":
      return (
        <div className="dash-card" data-kind="text">
          <div className="dash-card__text">
            <Markdown text={card.text} />
          </div>
        </div>
      );
  }
}
