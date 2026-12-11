import { builtinEngines, startNovi } from "@novi/server";
import { myDialect, myDriver } from "./engine.ts";

await startNovi({ engines: [...builtinEngines(), { driver: myDriver(), dialect: myDialect }] });
