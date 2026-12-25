/**
 * Runs the stand-in directory (`ldap-directory.ts`) until it is stopped,
 * for the directory's sign-in walkthrough, which a browser walks through
 * on a running Novi:
 *
 *   node test/support/ldap-serve.ts --base <Novi's address>
 *
 * It takes TLS from the start, with a certificate of its own making. For
 * each size the walkthrough runs at (`laptop`, `phone`) it holds three
 * people Novi does not know yet:
 *
 * - Cleo Marsh (`cleo-<size>`), in the group `analysts`, which is in `staff`;
 * - Dana Reed (`dana-<size>`), whom the directory has locked out after too
 *   many wrong passwords, so it refuses the right one too;
 * - Erin Shaw (`erin-<size>`), whose password was just reset: the directory
 *   takes it, and says that it must be changed.
 *
 * All have one password. Once it listens it prints the variables the
 * walkthrough reads, as `export NAME=value` lines, and then `ready`. The
 * certificate's lines are joined by `\n`, as the steps write a field of
 * several lines. `NOVI_TEST_LDAP_PORT` chooses its port.
 *
 * Beside it a page of its own takes what the steps ask of the stand-in
 * (`stand-in=`): `POST /remove/<name>` takes a person's entry away.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { makeCertificate } from "./certificate.ts";
import { type DirectoryEntry, startTestDirectory } from "./ldap-directory.ts";

const BASE = "dc=example,dc=com";
const PEOPLE = `ou=people,${BASE}`;
const GROUPS = `ou=groups,${BASE}`;
const SIZES = ["laptop", "phone"];
/** Wrong passwords in a row that lock an entry here: more than Novi sends on. */
const LOCKS_AFTER = 10;
const secret = () => randomBytes(12).toString("base64url");
const service = { dn: `cn=novi,ou=services,${BASE}`, password: secret() };
const password = secret();
const certificate = makeCertificate(["IP:127.0.0.1"]);

const dnOf = (name: string) => `uid=${name},${PEOPLE}`;
const place = (dn: string): DirectoryEntry => ({
  dn,
  attributes: { objectClass: ["organizationalUnit"] },
});
const person = (name: string, fullName: string): DirectoryEntry => ({
  dn: dnOf(name),
  password,
  attributes: {
    objectClass: ["inetOrgPerson"],
    uid: [name],
    cn: [fullName],
    mail: [`${name}@example.com`],
    entryUUID: [randomUUID()],
  },
});
const group = (name: string, member: string[]): DirectoryEntry => ({
  dn: `cn=${name},${GROUPS}`,
  attributes: { objectClass: ["groupOfNames"], cn: [name], member },
});

const directory = await startTestDirectory({
  entries: [
    place(BASE),
    place(PEOPLE),
    place(GROUPS),
    ...SIZES.flatMap((size) => [
      person(`cleo-${size}`, "Cleo Marsh"),
      person(`dana-${size}`, "Dana Reed"),
      person(`erin-${size}`, "Erin Shaw"),
    ]),
    group(
      "analysts",
      SIZES.map((size) => dnOf(`cleo-${size}`)),
    ),
    group("staff", [`cn=analysts,${GROUPS}`]),
  ],
  service,
  security: "tls",
  certificate,
  port: Number(process.env.NOVI_TEST_LDAP_PORT) || 0,
});
directory.lockAfter = LOCKS_AFTER;
for (const size of SIZES) {
  directory.failures.set(dnOf(`dana-${size}`), LOCKS_AFTER);
  // The policy's `changeAfterReset`.
  directory.policies.set(dnOf(`erin-${size}`), { error: 2 });
}

const asked = createServer((request, response) => {
  const [, name] = /^\/remove\/([\w-]+)$/.exec(request.url ?? "") ?? [];
  const at = name ? directory.entries.findIndex((entry) => entry.dn === dnOf(name)) : -1;
  if (request.method !== "POST" || at === -1) {
    response.writeHead(404).end(`There is nothing to do for ${request.url}.`);
    return;
  }
  directory.entries.splice(at, 1);
  response.end(`Took ${name} out of the directory.`);
});
await new Promise<void>((resolve) => asked.listen(0, "127.0.0.1", resolve));

const variables = {
  LDAP_PORT: String(directory.port),
  LDAP_CERTIFICATE: certificate.cert.trim().replaceAll("\n", "\\n"),
  LDAP_ACCOUNT: service.dn,
  LDAP_ACCOUNT_PASSWORD: service.password,
  LDAP_PEOPLE: PEOPLE,
  LDAP_GROUPS: GROUPS,
  LDAP_PASSWORD: password,
  STAND_IN: `http://127.0.0.1:${(asked.address() as AddressInfo).port}`,
};
for (const [name, value] of Object.entries(variables)) {
  console.log(`export NOVI_WALKTHROUGH_${name}=${value}`);
}
console.log("ready");

const stop = () => {
  asked.close();
  void directory.close().then(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
