import { describeEveryVisualization } from "./every.ts";
import { registry } from "./helpers.ts";

/**
 * Every built-in visualization, held to the suite in `every.ts`, in
 * `PARTS` files: this one holds the first part, `accounting-2.test.ts`
 * the second, and so on.
 */
describeEveryVisualization(registry, { part: 0 });
