import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A certificate that signed itself, as PEM: its own authority. */
export interface TestCertificate {
  cert: string;
  key: string;
}

/** The first and last moment a certificate is valid, as `YYYYMMDDHHMMSSZ`. */
export type Validity = readonly [from: string, until: string];

/** What `openssl ca` must be told before it signs: where it keeps its list, and that any name will do. */
const AUTHORITY = (folder: string) => `[ca]
default_ca = own
[own]
database = ${join(folder, "index")}
serial = ${join(folder, "serial")}
new_certs_dir = ${folder}
default_md = sha256
policy = any
copy_extensions = copy
[any]
commonName = supplied
`;

/**
 * Makes a certificate for `names` (`IP:127.0.0.1`, `DNS:ldap.example.com`)
 * with the system's `openssl`: valid today, or for as long as `validity`
 * says. `openssl req` takes such dates only from 3.4, `openssl ca` in every
 * version.
 */
export function makeCertificate(names: readonly string[], validity?: Validity): TestCertificate {
  const folder = mkdtempSync(join(tmpdir(), "novi-cert-"));
  const key = join(folder, "key");
  const cert = join(folder, "cert");
  const openssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });
  const request = [
    ...["-newkey", "rsa:2048", "-nodes", "-subj", "/CN=Novi test"],
    ...["-addext", `subjectAltName=${names.join(",")}`, "-keyout", key],
  ];
  try {
    if (validity === undefined) {
      openssl("req", "-x509", ...request, "-out", cert, "-days", "1");
    } else {
      const asked = join(folder, "request");
      const config = join(folder, "config");
      writeFileSync(config, AUTHORITY(folder));
      writeFileSync(join(folder, "index"), "");
      writeFileSync(join(folder, "serial"), "01\n");
      openssl("req", "-new", ...request, "-out", asked);
      openssl(
        ...["ca", "-batch", "-selfsign", "-notext", "-config", config],
        ...["-keyfile", key, "-in", asked, "-out", cert],
        ...["-startdate", validity[0], "-enddate", validity[1]],
      );
    }
    return { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
