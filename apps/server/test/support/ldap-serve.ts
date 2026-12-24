/**
 * Runs the stand-in directory (`ldap-directory.ts`) until it is stopped,
 * for the directory's sign-in walkthrough, which a browser walks through
 * on a running Novi:
 *
 *   node test/support/ldap-serve.ts --base <Novi's address>
 *
 * It takes TLS from the start, with a certificate of its own making, and
 * holds one person, Cleo Marsh (`cleo`), whom Novi does not know yet, in
 * the group `analysts`, which is in `staff`. Once it listens it prints the
 * variables the walkthrough reads, as `export NAME=value` lines, and then
 * `ready`. The certificate's lines are joined by `\n`, as the steps write
 * a field of several lines. `NOVI_TEST_LDAP_PORT` chooses its port.
 */

import { randomBytes } from "node:crypto";
import { makeCertificate } from "./certificate.ts";
import { type DirectoryEntry, startTestDirectory } from "./ldap-directory.ts";

const BASE = "dc=example,dc=com";
const PEOPLE = `ou=people,${BASE}`;
const GROUPS = `ou=groups,${BASE}`;
const secret = () => randomBytes(12).toString("base64url");
const service = { dn: `cn=novi,ou=services,${BASE}`, password: secret() };
const password = secret();
const cleo = `uid=cleo,${PEOPLE}`;
const certificate = makeCertificate(["IP:127.0.0.1"]);

const place = (dn: string): DirectoryEntry => ({
  dn,
  attributes: { objectClass: ["organizationalUnit"] },
});
const group = (name: string, member: string): DirectoryEntry => ({
  dn: `cn=${name},${GROUPS}`,
  attributes: { objectClass: ["groupOfNames"], cn: [name], member: [member] },
});

const directory = await startTestDirectory({
  entries: [
    place(BASE),
    place(PEOPLE),
    place(GROUPS),
    {
      dn: cleo,
      password,
      attributes: {
        objectClass: ["inetOrgPerson"],
        uid: ["cleo"],
        cn: ["Cleo Marsh"],
        mail: ["cleo@example.com"],
        entryUUID: ["6f0c1f2e-7d1b-4c55-9a55-0a4be3c7d201"],
      },
    },
    group("analysts", cleo),
    group("staff", `cn=analysts,${GROUPS}`),
  ],
  service,
  security: "tls",
  certificate,
  port: Number(process.env.NOVI_TEST_LDAP_PORT) || 0,
});

const variables = {
  PORT: String(directory.port),
  CERTIFICATE: certificate.cert.trim().replaceAll("\n", "\\n"),
  ACCOUNT: service.dn,
  ACCOUNT_PASSWORD: service.password,
  PEOPLE,
  GROUPS,
  PASSWORD: password,
};
for (const [name, value] of Object.entries(variables)) {
  console.log(`export NOVI_WALKTHROUGH_LDAP_${name}=${value}`);
}
console.log("ready");

const stop = () => {
  void directory.close().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
