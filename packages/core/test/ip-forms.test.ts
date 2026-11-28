import { describe, expect, it } from "vitest";
import { classifyAddress } from "../src/ip.js";
import { EgressGuard } from "../src/egress.js";
import { parsePolicy } from "../src/policy.js";

/**
 * An IPv6 address can carry an IPv4 address inside it, and a connection to
 * the outer one reaches the inner one. The check recognised that for two
 * prefixes, and only when the tail was written in dotted form -- which is not
 * how a URL parser hands it over: `new URL("http://[::ffff:169.254.169.254]/")`
 * yields `[::ffff:a9fe:a9fe]`. Everything else fell through as a public
 * address.
 */
describe("an IPv6 address that reaches private IPv4 space", () => {
  it.each([
    ["IPv4-mapped loopback, hex", "::ffff:7f00:1"],
    ["IPv4-mapped metadata, hex", "::ffff:a9fe:a9fe"],
    ["IPv4-mapped, fully expanded", "0:0:0:0:0:ffff:a00:1"],
    ["IPv4-translated (SIIT)", "::ffff:0:a9fe:a9fe"],
    ["NAT64 well-known prefix, hex", "64:ff9b::a9fe:a9fe"],
    ["NAT64 well-known prefix, loopback", "64:ff9b::7f00:1"],
    ["NAT64 local-use prefix", "64:ff9b:1::a9fe:a9fe"],
    ["IPv4-compatible, hex", "::a9fe:a9fe"],
    ["6to4 wrapping metadata", "2002:a9fe:a9fe::1"],
    ["6to4 wrapping loopback", "2002:7f00:1::"],
    ["6to4 wrapping RFC1918", "2002:c0a8:101::1"],
    ["Teredo", "2001:0:a9fe:a9fe::"]
  ])("is blocked: %s", (_label, address) => {
    expect(classifyAddress(address).blocked).toBe(true);
  });

  it("says which IPv4 address it embeds", () => {
    expect(classifyAddress("::ffff:a9fe:a9fe").reason).toMatch(/169\.254\.169\.254/);
    expect(classifyAddress("64:ff9b::a9fe:a9fe").reason).toMatch(/169\.254\.169\.254/);
    expect(classifyAddress("2002:7f00:1::").reason).toMatch(/127\.0\.0\.1/);
  });
});

describe("other IPv6 space that is not the public internet", () => {
  it.each([
    ["site-local (deprecated)", "fec0::1"],
    ["discard-only", "100::1"],
    ["unique local", "fd12:3456::1"],
    ["link-local", "fe80::1"],
    ["documentation", "2001:db8::1"],
    ["loopback", "::1"],
    ["unspecified", "::"],
    ["multicast", "ff02::1"]
  ])("is blocked: %s", (_label, address) => {
    expect(classifyAddress(address).blocked).toBe(true);
  });
});

describe("public addresses in the same shapes", () => {
  it.each([
    ["a global unicast address", "2606:4700:4700::1111"],
    ["IPv4-mapped public, dotted", "::ffff:8.8.8.8"],
    ["IPv4-mapped public, hex", "::ffff:808:808"],
    ["NAT64 of a public address", "64:ff9b::808:808"],
    ["6to4 of a public address", "2002:808:808::1"],
    ["with a zone id and brackets", "[2606:4700:4700::1111%eth0]"]
  ])("are still allowed: %s", (_label, address) => {
    expect(classifyAddress(address).blocked).toBe(false);
  });
});

describe("the guard, given a literal the URL parser has rewritten", () => {
  it("refuses a mapped metadata address even when literals are allowed and it is allowlisted", () => {
    const egress = parsePolicy({
      version: 1,
      egress: { allow: ["[::ffff:a9fe:a9fe]"], allow_http: true, allow_ip_literals: true }
    }).egress;
    const verdict = new EgressGuard(egress).check("http://[::ffff:169.254.169.254]/latest/meta-data/");
    expect(verdict.ok).toBe(false);
    expect(verdict.code).toBe("private-address");
  });
});
