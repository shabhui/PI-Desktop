import { describe, expect, it } from "vitest";
import * as shared from "./index.js";

describe("subagent concurrency configuration", () => {
  it("retains the default of ten and permits configured limits up to sixty-four", () => {
    expect(shared.DEFAULT_SUBAGENT_CONCURRENCY).toBe(10);
    expect(shared.MAX_CONFIGURED_SUBAGENT_CONCURRENCY).toBe(64);
    for (const limit of [1, 10, 11, 32, 64]) {
      expect(shared.normalizeSubagentConcurrencyLimit(limit)).toBe(limit);
      expect(shared.isSubagentConcurrencyLimit(limit)).toBe(true);
    }
  });

  it("defaults absent or malformed stored values without coercing or clamping them", () => {
    for (const value of [undefined, null, "12", "", true, false, 0, -1, 65, 1.5, NaN, Infinity, {}, []]) {
      expect(shared.normalizeSubagentConcurrencyLimit(value)).toBe(10);
      expect(shared.isSubagentConcurrencyLimit(value)).toBe(false);
    }
  });
});
