import { describe, expect, it } from "vite-plus/test";
import { memberDisplayName } from "./shared";

describe("memberDisplayName", () => {
  const me = { id: "user-me", name: "Carl Contractor" };

  it("uses the team list when it has the member", () => {
    const names = new Map([["user-owner", "Alex Rivera"]]);
    expect(memberDisplayName(names, me, "user-owner")).toBe("Alex Rivera");
  });

  it("shows your own name on your records and on records with no owner", () => {
    expect(memberDisplayName(new Map(), me, "user-me")).toBe("Carl Contractor");
    expect(memberDisplayName(new Map(), me, null)).toBe("Carl Contractor");
    expect(memberDisplayName(new Map(), { id: "", name: "" }, "")).toBe("—");
  });

  it("never puts your name on someone else's record when the team list isn't readable", () => {
    // A contractor managing a project sees the owner's time but can't read Team Members.
    expect(memberDisplayName(new Map(), me, "user-owner")).toBe("Team member");
  });
});
