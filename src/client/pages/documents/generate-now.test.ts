import { describe, expect, it } from "vite-plus/test";
import { generateNowMessage } from "./generate-now";

describe("generateNowMessage", () => {
  it("says what the template did with the invoice: emailed, a draft, charged", () => {
    expect(generateNowMessage({ sent: true })).toEqual({
      message: "Generated the invoice and emailed it to the client.",
      tone: "success",
    });
    expect(generateNowMessage({ sent: false }).message).toBe(
      "Generated a draft invoice from the template.",
    );
    expect(generateNowMessage({ sent: true, autoBill: { status: "charging" } }).message).toBe(
      "Generated the invoice and emailed it to the client; charging the client's saved card.",
    );
    expect(generateNowMessage({ sent: false, sendError: "Email isn't set up" })).toMatchObject({
      tone: "error",
    });
    expect(
      generateNowMessage({ sent: true, autoBill: { status: "failed", message: "Card declined" } }),
    ).toMatchObject({ tone: "error" });
  });
});
