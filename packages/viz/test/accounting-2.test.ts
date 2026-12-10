import { describeEveryVisualization, PARTS } from "./every.ts";
import { registry } from "./helpers.ts";

/** Part 2 of every built-in visualization held to the suite (`PARTS`). */
describeEveryVisualization(registry, { part: PARTS[1] ?? [] });
