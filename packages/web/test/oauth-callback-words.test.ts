import { describe, expect, it } from "vitest";
import { providerName } from "../ui/src/pages/oauth-callback-words";

describe("the sign-in success heading's provider name", () => {
  it("drops the .signin suffix sign-in keys are saved under", () => {
    expect(providerName("Notion.signin")).toBe("Notion");
    expect(providerName("notion.signin")).toBe("Notion");
    expect(providerName("linear.sign-in")).toBe("Linear");
  });

  it("still reads the older names", () => {
    expect(providerName("notion")).toBe("Notion");
    expect(providerName("notion_oauth")).toBe("Notion");
    expect(providerName("github-token")).toBe("Github");
  });

  it("splits on dots as well as dashes and underscores", () => {
    expect(providerName("acme.notes.signin")).toBe("Acme");
  });

  it("names a server in words, and a local one as the rest of the console does (UT2)", () => {
    expect(providerName("brave_search.signin")).toBe("Brave search");
    expect(providerName("local_server.signin")).toBe("the server on this computer");
  });

  it("gives nothing for a name with nothing left", () => {
    expect(providerName(".signin")).toBeNull();
    expect(providerName("")).toBeNull();
  });
});
