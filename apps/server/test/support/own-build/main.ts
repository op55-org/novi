import {
  builtinChannels,
  builtinEngines,
  builtinSignInProviders,
  builtinTools,
  startNovi,
  syncedEngine,
} from "@novi/server";
import { pager } from "./channel.ts";
import { myDialect, myDriver } from "./engine.ts";
import { Ledger, ledgerKind } from "./ledger.ts";
import { badges } from "./sign-in.ts";
import { countRows, whoAmI } from "./tools.ts";
import { functions } from "./written.ts";

await startNovi({
  engines: [
    ...builtinEngines(),
    { driver: myDriver(), dialect: myDialect },
    syncedEngine(ledgerKind(new Ledger())),
  ],
  functions,
  visualizations: new URL("./visualizations.ts", import.meta.url),
  tools: [...builtinTools(), whoAmI, countRows],
  channels: (rules) => [...builtinChannels(rules), pager(rules)],
  signInProviders: [...builtinSignInProviders(), badges()],
  webDist: new URL("./web/", import.meta.url),
});
