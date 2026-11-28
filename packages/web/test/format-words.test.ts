import { describe, expect, it } from "vitest";
import { relativeTime } from "../ui/src/kit/format";

describe("relativeTime", () => {
  it("says 'just now' for something made this very moment (UT5: 'Added by … in a moment')", () => {
    const now = 1_800_000_000_000;
    expect(relativeTime(now, now)).toBe("just now");
    expect(relativeTime(now - 5_000, now)).toBe("just now");
    expect(relativeTime(now + 5_000, now)).toBe("in a moment");
    expect(relativeTime(now + 10 * 60_000, now)).toBe("in 10 min");
  });
});
