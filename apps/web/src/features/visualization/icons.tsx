import {
  AlignVerticalSpaceAround,
  ChartArea,
  ChartBar,
  ChartCandlestick,
  ChartColumn,
  ChartColumnBig,
  ChartLine,
  ChartNoAxesColumn,
  ChartNoAxesCombined,
  ChartPie,
  ChartScatter,
  Funnel,
  Gauge,
  Goal,
  Grid3x3,
  Hash,
  LayoutDashboard,
  type LucideIcon,
  MapPin,
  Radar,
  Sun,
  Table,
  Table2,
  TrendingUp,
  Waypoints,
} from "lucide-react";

/**
 * The icons visualizations name (`VisualizationDefinition.icon`, a Lucide
 * icon's name), imported one by one so the app carries only these. A name
 * not listed shows a plain chart.
 */
const ICONS: Readonly<Record<string, LucideIcon>> = {
  table: Table,
  "table-2": Table2,
  hash: Hash,
  "trending-up": TrendingUp,
  gauge: Gauge,
  goal: Goal,
  "chart-line": ChartLine,
  "chart-area": ChartArea,
  "chart-column": ChartColumn,
  "chart-bar": ChartBar,
  "chart-no-axes-combined": ChartNoAxesCombined,
  "chart-pie": ChartPie,
  funnel: Funnel,
  "layout-dashboard": LayoutDashboard,
  sun: Sun,
  "chart-scatter": ChartScatter,
  "chart-column-big": ChartColumnBig,
  "align-vertical-space-around": AlignVerticalSpaceAround,
  "grid-3x3": Grid3x3,
  waypoints: Waypoints,
  radar: Radar,
  "chart-candlestick": ChartCandlestick,
  "map-pin": MapPin,
};

/** A visualization's icon, decorative: its name is always written beside it. */
export function VisualizationIcon({ name, className }: { name: string; className?: string }) {
  const Icon = ICONS[name] ?? ChartNoAxesColumn;
  return <Icon aria-hidden className={className} />;
}
