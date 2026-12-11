import { CONFORMANCE } from "./engines/index.ts";
import { describeConformance } from "./support/conformance.ts";

/**
 * The conformance suite (`support/conformance.ts`) on every registered live
 * engine and the example (`engines/index.ts`), each instance in a block of
 * its own: a case whose engine cannot start here is skipped, saying why.
 */
for (const descriptor of CONFORMANCE) {
  for (const instance of descriptor.instances) describeConformance(descriptor, instance);
}
