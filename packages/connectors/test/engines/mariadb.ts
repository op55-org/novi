import type { ConformanceDescriptor } from "../support/conformance.ts";
import { mariadbTarget, startFamily } from "./mysql-family.ts";

/** MariaDB's part in the drivers' tests (`mysql-family.ts`). */
export const MARIADB: ConformanceDescriptor = {
  id: "mariadb",
  instances: [
    { name: "MariaDB", start: () => startFamily(mariadbTarget()) },
    { name: "MariaDB over TLS", start: () => startFamily(mariadbTarget(), true) },
  ],
};
