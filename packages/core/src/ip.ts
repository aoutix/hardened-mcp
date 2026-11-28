import { isIP, isIPv4 } from "node:net";

/**
 * Address ranges that must never be reachable from a tool call: loopback,
 * link-local (including the cloud metadata endpoint at 169.254.169.254),
 * private space, CGNAT, and the various documentation and special-use blocks.
 */
const V4_BLOCKS: readonly [string, number, string][] = [
  ["0.0.0.0", 8, "this-network"],
  ["10.0.0.0", 8, "private (RFC1918)"],
  ["100.64.0.0", 10, "carrier-grade NAT"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local / cloud metadata"],
  ["172.16.0.0", 12, "private (RFC1918)"],
  ["192.0.0.0", 24, "IETF protocol assignments"],
  ["192.0.2.0", 24, "documentation (TEST-NET-1)"],
  ["192.168.0.0", 16, "private (RFC1918)"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation (TEST-NET-2)"],
  ["203.0.113.0", 24, "documentation (TEST-NET-3)"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"]
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function inV4Block(ip: number, base: string, bits: number): boolean {
  const baseInt = v4ToInt(base);
  if (baseInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (baseInt & mask);
}

export interface IpVerdict {
  readonly blocked: boolean;
  readonly reason?: string;
}

function classifyV4(ip: string): IpVerdict {
  const n = v4ToInt(ip);
  if (n === null) return { blocked: true, reason: `unparseable IPv4 address ${ip}` };
  if (n === 0xffffffff) return { blocked: true, reason: "broadcast address" };
  for (const [base, bits, label] of V4_BLOCKS) {
    if (inV4Block(n, base, bits)) return { blocked: true, reason: `${ip} is in ${base}/${bits} (${label})` };
  }
  return { blocked: false };
}

/**
 * The 16 bytes of an IPv6 address, or null if it is not one.
 *
 * Parsed to bytes rather than matched as text, because the text is not
 * stable: the same address can be written with a dotted IPv4 tail or in hex,
 * compressed or expanded, and a URL parser rewrites one into another. Every
 * prefix test below is then a comparison of numbers, which has one answer.
 */
function parseV6(ip: string): number[] | null {
  let addr = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();

  // A dotted IPv4 tail occupies the last two groups.
  const dotted = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (dotted) {
    const n = v4ToInt(dotted[2]!);
    if (n === null) return null;
    addr = `${dotted[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): string[] => (part.length === 0 ? [] : part.split(":"));
  let groups: string[];
  if (halves.length === 2) {
    const head = toGroups(halves[0]!);
    const tail = toGroups(halves[1]!);
    const fill = 8 - head.length - tail.length;
    if (fill < 0) return null;
    groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  } else {
    groups = toGroups(halves[0]!);
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push(value >>> 8, value & 0xff);
  }
  return bytes;
}

/** True when the first `bits` bits of an address equal those of `prefix`. */
function hasPrefix(bytes: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let i = 0; i < Math.ceil(bits / 8); i++) {
    const remaining = bits - i * 8;
    const mask = remaining >= 8 ? 0xff : (0xff << (8 - remaining)) & 0xff;
    if ((bytes[i]! & mask) !== ((prefix[i] ?? 0) & mask)) return false;
  }
  return true;
}

const dottedQuad = (bytes: readonly number[], at: number): string =>
  `${bytes[at]}.${bytes[at + 1]}.${bytes[at + 2]}.${bytes[at + 3]}`;

/*
 * Prefixes under which an IPv6 address is a wrapper around an IPv4 one, with
 * the offset of the embedded address. A connection to the wrapper is a
 * connection to what it wraps, so the wrapped address is what gets judged.
 */
const EMBEDS_V4: readonly { prefix: number[]; bits: number; at: number; label: string }[] = [
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], bits: 96, at: 12, label: "IPv4-mapped" },
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0], bits: 96, at: 12, label: "IPv4-translated" },
  { prefix: [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96, at: 12, label: "NAT64" },
  { prefix: [0x20, 0x02], bits: 16, at: 2, label: "6to4" }
];

/* IPv6 space that is not the public internet, whatever it contains. */
const V6_BLOCKS: readonly { prefix: number[]; bits: number; label: string }[] = [
  // Includes ::, ::1 and the deprecated IPv4-compatible addresses.
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96, label: "::/96 (loopback, unspecified, IPv4-compatible)" },
  { prefix: [0, 0x64, 0xff, 0x9b, 0, 0x01], bits: 48, label: "64:ff9b:1::/48 (local-use NAT64)" },
  { prefix: [0x01, 0, 0, 0, 0, 0, 0, 0], bits: 64, label: "100::/64 (discard-only)" },
  { prefix: [0x20, 0x01, 0, 0], bits: 32, label: "2001::/32 (Teredo tunnelling)" },
  { prefix: [0x20, 0x01, 0x0d, 0xb8], bits: 32, label: "2001:db8::/32 (documentation)" },
  { prefix: [0xfc], bits: 7, label: "fc00::/7 (unique local)" },
  { prefix: [0xfe, 0x80], bits: 10, label: "fe80::/10 (link-local)" },
  { prefix: [0xfe, 0xc0], bits: 10, label: "fec0::/10 (site-local)" },
  { prefix: [0xff], bits: 8, label: "ff00::/8 (multicast)" }
];

function classifyV6(ip: string): IpVerdict {
  const bytes = parseV6(ip);
  if (!bytes) return { blocked: true, reason: `unparseable IPv6 address ${ip}` };

  for (const form of EMBEDS_V4) {
    if (!hasPrefix(bytes, form.prefix, form.bits)) continue;
    const inner = classifyV4(dottedQuad(bytes, form.at));
    return inner.blocked
      ? { blocked: true, reason: `${ip} is an ${form.label} address that embeds ${inner.reason}` }
      : { blocked: false };
  }

  for (const block of V6_BLOCKS) {
    if (hasPrefix(bytes, block.prefix, block.bits)) {
      return { blocked: true, reason: `${ip} is in ${block.label}` };
    }
  }
  return { blocked: false };
}

/**
 * The IPv4 address an IPv6 literal wraps, as a dotted quad, or null. Covers
 * the mapped (`::ffff:a9fe:a9fe`, which is how a URL parser writes
 * `[::ffff:169.254.169.254]`), translated, NAT64 and 6to4 forms, and the old
 * IPv4-compatible `::a9fe:a9fe`. A caller deciding what kind of place an
 * address is judges the address it wraps (R2 N3).
 */
export function embeddedIPv4(ip: string): string | null {
  if (isIP(ip.replace(/^\[|\]$/g, "").split("%")[0]!) !== 6) return null;
  const bytes = parseV6(ip);
  if (!bytes) return null;
  for (const form of EMBEDS_V4) if (hasPrefix(bytes, form.prefix, form.bits)) return dottedQuad(bytes, form.at);
  // IPv4-compatible: 96 zero bits, then an address that isn't :: or ::1.
  if (hasPrefix(bytes, Array<number>(12).fill(0), 96) && (bytes[12]! | bytes[13]!) !== 0) return dottedQuad(bytes, 12);
  return null;
}

/** True with a reason when this literal address must not be connected to. */
export function classifyAddress(ip: string): IpVerdict {
  const family = isIP(ip.replace(/^\[|\]$/g, "").split("%")[0]!);
  if (family === 0) return { blocked: true, reason: `not an IP address: ${ip}` };
  return isIPv4(ip) ? classifyV4(ip) : classifyV6(ip);
}

export function isIpLiteral(host: string): boolean {
  return isIP(host.replace(/^\[|\]$/g, "")) !== 0;
}
