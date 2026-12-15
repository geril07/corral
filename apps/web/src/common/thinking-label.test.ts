import { expect, test } from "vite-plus/test";
import { thinkingLabel } from "./thinking-label.ts";

test("thinking labels distinguish explicit, known default, unknown default and unknown configuration", () => {
  expect(thinkingLabel({ explicitLevel: "High", effectiveLevel: "medium", modelKnown: true })).toBe(
    "High",
  );
  expect(thinkingLabel({ effectiveLevel: "medium", modelKnown: true })).toBe("Default (Medium)");
  expect(thinkingLabel({ effectiveLevel: null, modelKnown: true })).toBe("Default");
  expect(thinkingLabel({ effectiveLevel: "medium", modelKnown: false })).toBe("Unknown");
});
