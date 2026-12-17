import { describe, expect, it } from "vite-plus/test";
import { resourceListUrl } from "./api";

describe("resourceListUrl", () => {
  it("returns the bare list path with no filters", () => {
    expect(resourceListUrl("clients")).toBe("/api/resources/clients");
  });
  it("encodes the search query and list filters", () => {
    expect(
      resourceListUrl("invoices", "a&b", {
        includeArchived: true,
        visibilityState: 0,
        clientSourceId: "c 1",
      }),
    ).toBe(
      "/api/resources/invoices?q=a%26b&includeArchived=true&visibilityState=0&clientSourceId=c+1",
    );
  });
});
