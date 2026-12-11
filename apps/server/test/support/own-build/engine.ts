import type { Driver } from "@novi/connectors";
import type { Dialect } from "@novi/sql";

/**
 * An engine's two parts, as the guide's build of Novi names them
 * (`main.ts`): declared for the type checker, never run.
 */
export declare function myDriver(): Driver;
export declare const myDialect: Dialect;
