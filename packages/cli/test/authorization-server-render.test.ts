import { describe, expect, it } from "vitest";
import { expandPath, parsePolicy } from "hmcp-core";
import { describeAuthorizationServer } from "../src/render.js";

/** The `authorization_server` lines in `hardened-mcp policy`'s effective settings. */

describe("the authorization server in the effective settings", () => {
  it("says so when the block is absent", () => {
    expect(describeAuthorizationServer(parsePolicy({ version: 1 }))).toEqual(["auth server:    not configured"]);
  });

  it("says so when the block is switched off", () => {
    expect(describeAuthorizationServer(parsePolicy({ version: 1, authorization_server: { enabled: false } }))).toEqual([
      "auth server:    off (authorization_server.enabled: false)"
    ]);
  });

  it("prints every setting, defaults included, when it is on", () => {
    const lines = describeAuthorizationServer(parsePolicy({ version: 1, authorization_server: {} }));
    expect(lines).toEqual([
      `auth server:    on, sign-in by connect-code, kept in ${expandPath("~/.hmcp/oauth-server.sqlite")}`,
      "                redirects to https://claude.ai/api/mcp/auth_callback, " +
        "https://claude.com/api/mcp/auth_callback, https://chatgpt.com/connector_platform_oauth_redirect",
      "                self-registration on (at most 500 unused clients); metadata documents from claude.ai, " +
        "claude.com, chatgpt.com",
      "                access token 3600s, sign in again after 30 days unused or 90 days in all"
    ]);
  });

  it("prints what was changed from the defaults", () => {
    const lines = describeAuthorizationServer(
      parsePolicy({
        version: 1,
        authorization_server: {
          redirect_uris: [],
          allow_loopback_redirects: true,
          dcr: { enabled: false },
          cimd: { enabled: false },
          access_token_seconds: 600,
          refresh_idle_days: 7,
          connection_max_days: 14
        }
      })
    );
    expect(lines[1]).toBe("                redirects to (nothing listed), and to any address on this machine");
    expect(lines[2]).toBe("                self-registration off; metadata documents off");
    expect(lines[3]).toBe("                access token 600s, sign in again after 7 days unused or 14 days in all");
  });
});
