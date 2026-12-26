import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A server's private key and its certificate, which is its own authority (PEM). */
export interface TestCertificate {
  key: string;
  cert: string;
}

/**
 * A certificate for `names` (`DNS:localhost`, `IP:127.0.0.1`), made for the
 * run by the system's `openssl`, trusted only by a client given it as its
 * authority. A client given two needs them of different subjects: of
 * several with one subject, OpenSSL looks for a server's own among the
 * trusted at one alone.
 */
export function testCertificate(names: readonly string[], subject = "novi-test"): TestCertificate {
  const folder = mkdtempSync(join(tmpdir(), "novi-cert-"));
  const key = join(folder, "key");
  const cert = join(folder, "cert");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        `/CN=${subject}`,
        "-addext",
        `subjectAltName=${names.join(",")}`,
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

let local: TestCertificate | null | undefined;

/** One certificate for `localhost` for every test of a process; null where the machine has no `openssl`. */
export function localCertificate(): TestCertificate | null {
  if (local === undefined) {
    try {
      local = testCertificate(["DNS:localhost"]);
    } catch {
      local = null;
    }
  }
  return local;
}
