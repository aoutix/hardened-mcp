import { describe, expect, it } from "vitest";
import { redactArgs } from "../src/redact.js";

/**
 * A secret is kept out of the audit log, the approvals database and every
 * approval prompt by the *name* of the argument it is under. The name check
 * only recognised a secret word set off by `_`, `-` or `.`, so `password` was
 * redacted and `userPassword` was written to disk in clear. Most JSON APIs
 * use camelCase.
 */
describe("secret argument names", () => {
  it.each([
    "userPassword",
    "dbPassword",
    "newPassword",
    "accessToken",
    "authToken",
    "refreshToken",
    "idToken",
    "clientSecret",
    "secretKey",
    "apiKey",
    "privateKey",
    "sessionId",
    "XAuthToken",
    "AWSSecretAccessKey",
    "passphrase",
    "pwd",
    "tokens",
    "secrets",
    "creditCard",
    "credit_card_number",
    "cardNumber"
  ])("redacts %s", (key) => {
    expect(redactArgs({ [key]: "hunter2-value" })[key]).toBe("[redacted:key]");
  });

  it("still redacts every form it already did", () => {
    for (const key of ["password", "api_key", "x-auth-token", "client_secret", "card_number", "my.token.value"]) {
      expect(redactArgs({ [key]: "v" })[key]).toBe("[redacted:key]");
    }
  });

  it.each(["author", "authorId", "tokenizer", "spinner", "pinned", "compass", "secretary", "sessions_total", "id", "amount"])(
    "leaves %s alone",
    (key) => {
      expect(redactArgs({ [key]: "visible" })[key]).toBe("visible");
    }
  );

  it("applies at any depth", () => {
    const out = redactArgs({ user: { profile: { loginPassword: "x", name: "ada" } } }) as {
      user: { profile: Record<string, unknown> };
    };
    expect(out.user.profile).toEqual({ loginPassword: "[redacted:key]", name: "ada" });
  });
});
