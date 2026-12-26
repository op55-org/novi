import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A certificate that signed itself, as PEM: its own authority. */
export interface TestCertificate {
  cert: string;
  key: string;
}

/**
 * Makes a certificate for `names` (`IP:127.0.0.1`, `DNS:ldap.example.com`)
 * with the system's `openssl`. `dates` are its own arguments for a
 * certificate that is not valid now.
 */
export function makeCertificate(
  names: readonly string[],
  dates: readonly string[] = ["-days", "1"],
): TestCertificate {
  const folder = mkdtempSync(join(tmpdir(), "novi-cert-"));
  const key = join(folder, "key");
  const cert = join(folder, "cert");
  try {
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=Novi test"],
        ...["-addext", `subjectAltName=${names.join(",")}`],
        ...["-keyout", key, "-out", cert, ...dates],
      ],
      { stdio: "ignore" },
    );
    return { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
