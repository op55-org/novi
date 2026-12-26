import type { CSSProperties, ReactNode } from "react";
import { wholeOnHover } from "../../../ui/index.ts";
import { type Box, COLUMNS, GAP, ROW_HEIGHT } from "../layout.ts";

/**
 * The grid while viewing: each card at its place and size from the start,
 * before any answer, so nothing moves as answers arrive. Cards are in the
 * page in reading order (by row, then column), which is the order focus and
 * a screen reader follow, and the order they stack in on a phone.
 */
export interface ViewGridItem extends Box {
  id: string;
  /** How tall it is on a phone, where cards stack in one column. */
  phoneHeight: "small" | "medium" | "large" | "auto";
}

/** A card's title or a section's heading, where one line cuts it short beside other cards. */
export const wholeTitles = wholeOnHover(".dash-card__title, .dash-card__heading");

export function ViewGrid({
  items,
  renderItem,
}: {
  items: readonly ViewGridItem[];
  renderItem: (id: string) => ReactNode;
}) {
  const style = {
    "--dash-columns": COLUMNS,
    "--dash-row": `${ROW_HEIGHT}px`,
    "--dash-gap": `${GAP}px`,
  } as CSSProperties;
  return (
    <div className="dash-grid" style={style} onPointerOver={wholeTitles}>
      {items.map((item) => (
        <div
          key={item.id}
          className="dash-grid__item"
          data-card-id={item.id}
          data-phone-height={item.phoneHeight}
          style={
            {
              "--dash-x": item.x + 1,
              "--dash-y": item.y + 1,
              "--dash-w": item.w,
              "--dash-h": item.h,
            } as CSSProperties
          }
        >
          {renderItem(item.id)}
        </div>
      ))}
    </div>
  );
}
