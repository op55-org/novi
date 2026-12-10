import { describeEveryVisualization, PARTS } from "./every.ts";
import { registry } from "./helpers.ts";

/** Part 4 of every built-in visualization held to the suite (`PARTS`). */
describeEveryVisualization(registry, { part: PARTS[3] ?? [] });
