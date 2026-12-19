// The Day, Week and Month views show the failed load with Retry, not an empty day (#540).
import { describe, expect, it } from "vite-plus/test";
import { windowLoadFailed } from "./time-tracking";

describe("windowLoadFailed", () => {
  it("is true only when the load failed and no entries are shown", () => {
    expect(windowLoadFailed({ isError: true, data: undefined })).toBe(true);
    expect(windowLoadFailed({ isError: false, data: undefined })).toBe(false);
    expect(windowLoadFailed({ isError: false, data: [] })).toBe(false);
    // A refresh that fails keeps the entries already on screen.
    expect(windowLoadFailed({ isError: true, data: [] })).toBe(false);
  });
});
