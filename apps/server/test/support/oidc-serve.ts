/**
 * Runs the test provider (`oidc-provider.ts`) until it is stopped, for the
 * sign-in walkthrough, which a browser walks through on a running Novi:
 *
 *   node test/support/oidc-serve.ts --base <Novi's address>
 *
 * It registers one confidential client whose callback addresses are those
 * Novi gives its first few providers of the kind (`<base>/auth/oidc/callback`,
 * then `oidc-2` and on), and two people: the walkthrough's administrator
 * (`NOVI_SCREENSHOT_EMAIL`, in the provider's `sales` group) and Bo Ode,
 * whom Novi does not know yet. Its page lists them to choose from. Once it
 * listens it prints the variables the walkthrough reads, as `export
 * NAME=value` lines, and then `ready`. Novi must be allowed plain http to
 * a loopback address (`NOVI_SIGN_IN_LOOPBACK_HTTP=true`).
 */

import { randomBytes } from "node:crypto";
import { startTestProvider } from "./oidc-provider.ts";

function base(argv: string[]): string {
  const at = argv.indexOf("--base");
  const value = at === -1 ? undefined : argv[at + 1];
  if (!value) throw new Error("Give --base, Novi's address.");
  return value.replace(/\/$/, "");
}

const novi = base(process.argv.slice(2));
const adminEmail = process.env.NOVI_SCREENSHOT_EMAIL ?? "ada@example.com";
const clientId = "novi-walkthrough";
const clientSecret = randomBytes(18).toString("base64url");
const slugs = ["oidc", "oidc-2", "oidc-3", "oidc-4", "oidc-5"];

const provider = await startTestProvider({
  clients: [
    {
      clientId,
      clientSecret,
      redirectUris: slugs.map((slug) => `${novi}/auth/${slug}/callback`),
    },
  ],
  people: [
    {
      sub: "ada-0001",
      claims: {
        email: adminEmail,
        email_verified: true,
        name: "Ada Admin",
        groups: ["sales", "staff"],
      },
    },
    {
      sub: "bo-0002",
      claims: {
        email: "bo@example.com",
        email_verified: true,
        name: "Bo Ode",
        groups: ["sales"],
      },
    },
  ],
});

console.log(`export NOVI_WALKTHROUGH_ISSUER=${provider.issuer}`);
console.log(`export NOVI_WALKTHROUGH_CLIENT_ID=${clientId}`);
console.log(`export NOVI_WALKTHROUGH_CLIENT_SECRET=${clientSecret}`);
console.log("ready");

const stop = () => {
  void provider.close().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
