import { conformancePart } from "./engines/index.ts";
import { describeConformance } from "./support/conformance.ts";

/** Part 2 of the engines the conformance suite runs on (`conformance.test.ts`). */
for (const { engine, instance } of conformancePart(1)) describeConformance(engine, instance);
