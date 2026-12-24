import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/** A certificate for `localhost`, its key, and the authority that signed it. */
export interface Certificates {
  ca: string;
  cert: string;
  key: string;
}

/**
 * An authority and a certificate it signed for `localhost`, good for two
 * days, made with the machine's `openssl`; null where it has none, and a
 * test that needs them is skipped.
 */
export async function certificates(): Promise<Certificates | null> {
  const run = promisify(execFile);
  const folder = await mkdtemp(join(tmpdir(), "novi-certificates-"));
  const at = (name: string) => join(folder, name);
  const key = ["-newkey", "rsa:2048", "-nodes"];
  try {
    await writeFile(at("names"), "subjectAltName=DNS:localhost\n");
    await run("openssl", [
      ...["req", "-x509", ...key, "-days", "2", "-subj", "/CN=Novi test authority"],
      ...["-keyout", at("ca.key"), "-out", at("ca.pem")],
    ]);
    await run("openssl", [
      ...["req", ...key, "-subj", "/CN=localhost"],
      ...["-keyout", at("server.key"), "-out", at("server.csr")],
    ]);
    await run("openssl", [
      ...["x509", "-req", "-days", "2", "-in", at("server.csr"), "-CAcreateserial"],
      ...["-CA", at("ca.pem"), "-CAkey", at("ca.key"), "-extfile", at("names")],
      ...["-out", at("server.pem")],
    ]);
    const [ca, cert, own] = await Promise.all(
      ["ca.pem", "server.pem", "server.key"].map((name) => readFile(at(name), "utf8")),
    );
    return ca === undefined || cert === undefined || own === undefined
      ? null
      : { ca, cert, key: own };
  } catch {
    return null;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

let shared: Promise<Certificates | null> | undefined;

/** One set of `certificates` for every test of a process. */
export function sharedCertificates(): Promise<Certificates | null> {
  shared ??= certificates();
  return shared;
}
