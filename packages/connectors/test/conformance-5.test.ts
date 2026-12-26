import { conformancePart } from "./engines/index.ts";
import { describeConformance } from "./support/conformance.ts";

/** Part 5 of the engines the conformance suite runs on (`conformance.test.ts`). */
for (const { engine, instance } of conformancePart(4)) describeConformance(engine, instance);
