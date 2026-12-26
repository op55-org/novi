import { conformancePart } from "./engines/index.ts";
import { describeConformance } from "./support/conformance.ts";

/**
 * The conformance suite (`support/conformance.ts`) on every registered live
 * engine and the example (`engines/index.ts`), each instance in a block of
 * its own: a case whose engine cannot start here is skipped, saying why.
 * This is the first part of them; `conformance-2.test.ts` holds the second,
 * and so on.
 */
for (const { engine, instance } of conformancePart(0)) describeConformance(engine, instance);
