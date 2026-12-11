import type { ConformanceDescriptor } from "../support/conformance.ts";
import { mysqlTarget, startFamily } from "./mysql-family.ts";

/** MySQL's part in the drivers' tests (`mysql-family.ts`). */
export const MYSQL: ConformanceDescriptor = {
  id: "mysql",
  instances: [{ name: "MySQL", start: () => startFamily(mysqlTarget()) }],
};
