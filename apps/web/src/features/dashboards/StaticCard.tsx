import type { CardInput } from "@novi/core";
import { linkDestination } from "@novi/core";
import { ExternalLink, Markdown } from "../../ui/index.ts";

/** A read-only text, heading or link card. No HTML or images come from its author. */
export function StaticCard({ card }: { card: Exclude<CardInput, { kind: "question" }> }) {
  switch (card.kind) {
    case "heading":
      return <h2 className="dash-card__heading">{card.text}</h2>;
    case "link":
      return (
        <div className="dash-card__link">
          <ExternalLink href={card.url}>{card.title || card.url}</ExternalLink>
          {card.title ? <span>({linkDestination(card.url)})</span> : null}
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
