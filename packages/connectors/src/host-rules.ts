import { type AddressBlock, inBlock, parseBlock, unwrapAddress } from "./addresses.ts";

/**
 * Hosts as Novi's settings name them, in the operator's `NOVI_ALLOWED_HOSTS`
 * and in a data source's own list of hosts:
 *
 * | Entry | Names |
 * | --- | --- |
 * | `db.example.com` | That host |
 * | `.example.com` | The domain and every host under it |
 * | `*.example.com` | Every host under the domain |
 * | `10.1.2.3`, `10.0.0.0/8`, `fd00::/8` | That address, or each of a network's |
 */
export type HostRule =
  | { kind: "name"; name: string }
  | { kind: "domain"; suffix: string; includeSelf: boolean }
  | { kind: "block"; block: AddressBlock };

/** What an entry names; null where it is none of them. */
export function parseRule(entry: string): HostRule | null {
  const text = entry.trim().toLowerCase();
  const block = parseBlock(text);
  if (block !== null)
    return { kind: "block", block: { ...block, bytes: unwrapAddress(block.bytes) } };
  if (text.startsWith("*.")) return { kind: "domain", suffix: text.slice(1), includeSelf: false };
  if (text.startsWith(".")) return { kind: "domain", suffix: text, includeSelf: true };
  if (!/^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/.test(text)) return null;
  return { kind: "name", name: text };
}

/** Whether a rule names the host `name`, in small letters and without a dot at its end. */
export function nameAllowed(name: string, rules: readonly HostRule[]): boolean {
  return rules.some((rule) => {
    if (rule.kind === "name") return rule.name === name;
    if (rule.kind === "domain") {
      return name.endsWith(rule.suffix) || (rule.includeSelf && name === rule.suffix.slice(1));
    }
    return false;
  });
}

/** Whether a rule names `address`, unwrapped (`unwrapAddress`). */
export function addressAllowed(address: Uint8Array, rules: readonly HostRule[]): boolean {
  return rules.some((rule) => rule.kind === "block" && inBlock(address, rule.block));
}
