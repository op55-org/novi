/**
 * Runs the test SAML provider (`saml-provider.ts`) until it is stopped, for
 * the SAML walkthrough, which a browser walks through on a running Novi:
 *
 *   node test/support/saml-serve.ts --base <Novi's address>
 *
 * It registers the entity IDs and callback addresses Novi gives its first
 * few providers of the kind (`<base>/auth/saml/...`, then `saml-2` and on),
 * and two people: the walkthrough's administrator
 * (`NOVI_SCREENSHOT_EMAIL`) and Cy Vale, whom Novi does not know yet. It
 * is reached by Novi's own host name: over plain http a browser sends
 * Novi's cookie with a posted form only from the same site, which another
 * port of one host is. Once it listens it prints the variables the
 * walkthrough reads, as `export NAME=value` lines, and then `ready`. Novi
 * must be allowed plain http to a loopback address
 * (`NOVI_SIGN_IN_LOOPBACK_HTTP=true`).
 */

import { startSamlProvider } from "./saml-provider.ts";

function base(argv: string[]): string {
  const at = argv.indexOf("--base");
  const value = at === -1 ? undefined : argv[at + 1];
  if (!value) throw new Error("Give --base, Novi's address.");
  return value.replace(/\/$/, "");
}

const novi = base(process.argv.slice(2));
const adminEmail = process.env.NOVI_SCREENSHOT_EMAIL ?? "ada@example.com";
const slugs = ["saml", "saml-2", "saml-3", "saml-4", "saml-5"];

const provider = await startSamlProvider({
  host: new URL(novi).hostname,
  applications: slugs.map((slug) => ({
    entityId: `${novi}/auth/${slug}/metadata`,
    callback: `${novi}/auth/${slug}/callback`,
  })),
  people: [
    {
      nameId: "ada-0001",
      attributes: { email: adminEmail, displayName: "Ada Admin", groups: ["staff"] },
    },
    {
      nameId: "cy-0003",
      attributes: { email: "cy@example.com", displayName: "Cy Vale", groups: ["staff"] },
    },
  ],
});

console.log(`export NOVI_WALKTHROUGH_SAML_METADATA=${provider.metadataUrl}`);
console.log(`export NOVI_WALKTHROUGH_SAML_START=${provider.startUrl}`);
console.log("ready");

const stop = () => {
  void provider.close().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
