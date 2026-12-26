import { athena } from "../../src/index.ts";
import type { EngineDescriptor } from "./descriptor.ts";
import { TRINO } from "./trino.ts";

/**
 * Amazon Athena. Its dialect is the Trino family's, so its statements are
 * Trino's letter for letter but where `test/athena.test.ts` says: Trino's
 * cases hold what they mean, and Athena, which reads files in Amazon S3 of
 * an account's own, has no engine to run them on again.
 */
const SAME_AS_TRINO =
  "Athena's statements are Trino's (athena.test.ts holds them alike), whose cases run in the block named trino; Athena itself runs in an AWS account alone.";

export const ATHENA: EngineDescriptor = {
  ...TRINO,
  id: "athena",
  dialect: athena,
  languages: [athena],
  instances: [{ name: "athena", open: async () => ({ lacking: SAME_AS_TRINO }) }],
};
