import type { IconAttribute, VisualizationIcon as IconData, IconShape } from "@novi/viz";
import { createElement } from "react";

/**
 * A visualization's icon, drawn from its definition's shapes on a 24 by 24
 * grid, stroked in the text's color as Lucide's icons are. Only shapes and
 * their geometry are drawn: anything else in the data is left out. It is
 * decorative: the visualization's name is always written beside it.
 */

const SHAPES: ReadonlySet<string> = new Set<IconShape>([
  "path",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "rect",
]);

const ATTRIBUTES: readonly IconAttribute[] = [
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "width",
  "height",
  "points",
  "fill",
];

/** Bars of three heights: the icon of a definition that draws none. */
const PLAIN: IconData = [
  ["path", { d: "M5 21v-6" }],
  ["path", { d: "M12 21V9" }],
  ["path", { d: "M19 21V3" }],
];

/** A visualization's icon (`VisualizationDefinition.icon`), decorative. */
export function VisualizationIcon({ icon, className }: { icon: IconData; className?: string }) {
  const shapes = icon.length > 0 ? icon : PLAIN;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable="false"
      className={className}
    >
      {shapes.map(([shape, attributes], index) => {
        if (!SHAPES.has(shape)) return null;
        const props: Record<string, string | number> = { key: index };
        for (const name of ATTRIBUTES) {
          const value = attributes[name];
          if (typeof value === "string") props[name] = value;
        }
        return createElement(shape, props);
      })}
    </svg>
  );
}
