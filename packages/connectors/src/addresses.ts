import { isIP } from "node:net";

/**
 * IP addresses as bytes, and the ranges Novi refuses or an operator allows.
 * Every check runs on the bytes, so an address is judged the same however it
 * is written (`::ffff:169.254.169.254`, `::ffff:a9fe:a9fe`, `169.254.169.254`).
 */

/** An address: 4 bytes for IPv4, 16 for IPv6. */
export type AddressBytes = Uint8Array;

/** A block of addresses: its first bytes and how many leading bits must match. */
export interface AddressBlock {
  bytes: AddressBytes;
  prefix: number;
}

/** The bytes of an IP literal (brackets and an IPv6 zone index are allowed); null if it is not one. */
export function parseAddress(text: string): AddressBytes | null {
  let address = text.trim();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  const version = isIP(address);
  if (version === 4) return parseIPv4(address);
  if (version === 6) return parseIPv6(address);
  return null;
}

function parseIPv4(text: string): AddressBytes | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i] ?? "";
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

function parseIPv6(text: string): AddressBytes | null {
  let head = text;
  let tail: number[] = [];
  // A trailing dotted IPv4 part stands for the last two groups.
  const lastColon = head.lastIndexOf(":");
  const trailing = head.slice(lastColon + 1);
  if (trailing.includes(".")) {
    const v4 = parseIPv4(trailing);
    if (v4 === null) return null;
    tail = [((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0)];
    head = head.slice(0, lastColon + 1);
    if (head.endsWith(":") && !head.endsWith("::")) head = head.slice(0, -1);
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const groups = (half: string | undefined): number[] | null => {
    if (half === undefined || half === "") return [];
    const out: number[] = [];
    for (const group of half.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const left = groups(halves[0]);
  const right = halves.length === 2 ? groups(halves[1]) : [];
  if (left === null || right === null) return null;
  const known = left.length + right.length + tail.length;
  let all: number[];
  if (halves.length === 2) {
    if (known > 7) return null;
    all = [...left, ...new Array<number>(8 - known).fill(0), ...right, ...tail];
  } else {
    all = [...left, ...tail];
  }
  if (all.length !== 8) return null;
  const bytes = new Uint8Array(16);
  all.forEach((group, i) => {
    bytes[i * 2] = group >> 8;
    bytes[i * 2 + 1] = group & 0xff;
  });
  return bytes;
}

/** A block written as an address or `address/prefix`; null if it is not one. */
export function parseBlock(text: string): AddressBlock | null {
  const slash = text.indexOf("/");
  const bytes = parseAddress(slash < 0 ? text : text.slice(0, slash));
  if (bytes === null) return null;
  const bits = bytes.length * 8;
  if (slash < 0) return { bytes, prefix: bits };
  const prefixText = text.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  if (prefix > bits) return null;
  return { bytes, prefix };
}

/** Whether `address` is inside `block`. IPv4 and IPv6 never match each other. */
export function inBlock(address: AddressBytes, block: AddressBlock): boolean {
  if (address.length !== block.bytes.length) return false;
  let bits = block.prefix;
  for (let i = 0; bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if (((address[i] ?? 0) & mask) !== ((block.bytes[i] ?? 0) & mask)) return false;
  }
  return true;
}

const block = (text: string): AddressBlock => {
  const parsed = parseBlock(text);
  if (parsed === null) throw new Error(`Bad built-in address block ${text}`);
  return parsed;
};

/**
 * IPv6 forms that carry an IPv4 address in their last four bytes: mapped
 * (`::ffff:a.b.c.d`), the deprecated compatible form (`::a.b.c.d`), and the
 * well-known NAT64 prefix, which a gateway translates to the IPv4 address.
 */
const EMBEDS_IPV4 = [block("::ffff:0:0/96"), block("::/96"), block("64:ff9b::/96")];

/**
 * The IPv4 address `address` stands for, if it embeds one; else itself. The
 * IPv6 unspecified and loopback addresses (`::`, `::1`) are kept as they are.
 */
export function unwrapAddress(address: AddressBytes): AddressBytes {
  if (address.length !== 16) return address;
  const isZeroPrefix = address.slice(0, 15).every((byte) => byte === 0);
  if (isZeroPrefix && (address[15] ?? 0) <= 1) return address;
  for (const embedding of EMBEDS_IPV4) {
    if (inBlock(address, embedding)) return address.slice(12, 16);
  }
  return address;
}

/** Why an address may never be connected to, or null if it may be. */
export function refusedReason(address: AddressBytes): string | null {
  const plain = unwrapAddress(address);
  for (const rule of NEVER) {
    if (inBlock(plain, rule.block)) return rule.reason;
  }
  return null;
}

const LINK_LOCAL = "a link-local address, which is where cloud metadata services live";
const METADATA = "a cloud metadata service";
const NOT_A_DESTINATION = "not an address a server can connect to";

/**
 * Addresses refused whatever the operator allows: link-local ranges (which
 * hold the metadata services of AWS, Azure, GCP, and others, at
 * 169.254.169.254 and 169.254.170.2), AWS's IPv6 metadata address, Alibaba
 * Cloud's metadata address, and addresses that are not destinations.
 */
const NEVER: { block: AddressBlock; reason: string }[] = [
  { block: block("169.254.0.0/16"), reason: LINK_LOCAL },
  { block: block("fe80::/10"), reason: LINK_LOCAL },
  { block: block("fd00:ec2::254/128"), reason: METADATA },
  { block: block("100.100.100.200/32"), reason: METADATA },
  { block: block("0.0.0.0/8"), reason: NOT_A_DESTINATION },
  { block: block("::/128"), reason: NOT_A_DESTINATION },
  { block: block("224.0.0.0/4"), reason: NOT_A_DESTINATION },
  { block: block("255.255.255.255/32"), reason: NOT_A_DESTINATION },
  { block: block("ff00::/8"), reason: NOT_A_DESTINATION },
];

/**
 * Addresses of private networks and of this machine: loopback, the private
 * ranges of RFC 1918 and RFC 4193, and shared address space (RFC 6598).
 * Requests to a service (`resolveHost` with `privateAllowed: false`) reach
 * them only where the operator lists them.
 */
const PRIVATE: AddressBlock[] = [
  block("127.0.0.0/8"),
  block("10.0.0.0/8"),
  block("172.16.0.0/12"),
  block("192.168.0.0/16"),
  block("100.64.0.0/10"),
  block("::1/128"),
  block("fc00::/7"),
];

/** Whether an address is on a private network or this machine (see `PRIVATE`). */
export function isPrivate(address: AddressBytes): boolean {
  const plain = unwrapAddress(address);
  return PRIVATE.some((range) => inBlock(plain, range));
}

/** An address as text, IPv4 dotted or IPv6 in full groups. */
export function formatAddress(address: AddressBytes): string {
  if (address.length === 4) return Array.from(address).join(".");
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push((((address[i] ?? 0) << 8) | (address[i + 1] ?? 0)).toString(16));
  }
  return groups.join(":");
}
