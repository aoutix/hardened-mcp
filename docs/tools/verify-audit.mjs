#!/usr/bin/env node
/*
 * An independent verifier for a hardened-mcp audit log.
 *
 * Written from `docs/AUDIT-FORMAT.md` alone, with no import from this project,
 * so that checking a log does not require trusting the binary that wrote it.
 * If this and `hmcp audit verify` ever disagree, one of them is wrong and the
 * document says which should win.
 *
 *   node docs/tools/verify-audit.mjs <audit.jsonl> [expected-head-hash]
 *
 * Exits 0 when the chain is intact (and, if given, the expected head is still
 * in it), 1 otherwise.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function normalize(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return String(value);
    if (typeof value === "bigint") return value.toString();
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value instanceof Date) return value.toISOString();
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    // Defined rather than assigned, so a key called __proto__ becomes an own
    // property instead of silently replacing the prototype.
    Object.defineProperty(out, key, {
      value: normalize(value[key]),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}

const canonical = (value) => JSON.stringify(normalize(value));

function sha256(...parts) {
  const h = createHash("sha256");
  for (const part of parts) h.update(part, "utf8");
  return h.digest("hex");
}

const [, , path, expectedHead] = process.argv;
if (!path) {
  console.error("usage: node verify-audit.mjs <audit.jsonl> [expected-head-hash]");
  process.exit(2);
}

const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim().length > 0);
let prev = "0".repeat(64);
let expectedSeq = 0;
let problems = 0;
let headAt = null;

for (const [index, line] of lines.entries()) {
  const lineNo = index + 1;
  let record;
  try {
    record = JSON.parse(line);
  } catch (err) {
    console.log(`line ${lineNo}: unparseable JSON: ${err.message}`);
    problems++;
    continue;
  }
  if (record.seq !== expectedSeq) {
    console.log(`line ${lineNo}: seq ${record.seq}, expected ${expectedSeq} (a record was removed or reordered)`);
    problems++;
  }
  if (record.prev_hash !== prev) {
    console.log(`line ${lineNo}: prev_hash does not match the previous record's hash`);
    problems++;
  }
  const recomputed = sha256(record.prev_hash, canonical({ ...record, hash: undefined }));
  if (recomputed !== record.hash) {
    console.log(`line ${lineNo}: record altered (contents hash to ${recomputed.slice(0, 12)}…)`);
    problems++;
  }
  if (expectedHead && record.hash === expectedHead) headAt = index;
  prev = record.hash;
  expectedSeq = record.seq + 1;
}

if (expectedHead && headAt === null) {
  console.log(
    `the expected head ${expectedHead.slice(0, 12)}… is not in this log: either records after it ` +
      `were removed -- which the chain alone cannot detect, because what remains still verifies -- ` +
      `or that head came from a different log`
  );
  problems++;
}

if (problems === 0) {
  console.log(`${path}: ${lines.length} record(s), chain intact.`);
  console.log(`head: ${prev}`);
  if (expectedHead) console.log(`the expected head is still present, at record ${headAt}.`);
} else {
  console.log(`${path}: ${problems} problem(s). Treat it as an incident.`);
}
process.exit(problems === 0 ? 0 : 1);
