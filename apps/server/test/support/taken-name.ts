import { builtinEngines, builtinSignInProviders, startNovi } from "@novi/server";
import { badges } from "./own-build/sign-in.ts";

/** A build whose sign-in provider has the type of one of Novi's own: `offered.test.ts` starts it. */
await startNovi({
  engines: builtinEngines(),
  signInProviders: [...builtinSignInProviders(), { ...badges(), type: "oidc" }],
});
