import { expect, test } from "vite-plus/test";
import { thinkingLabel } from "./thinking-label.ts";

test("thinking labels distinguish explicit, known default, unknown default and unknown configuration", () => {
  expect(thinkingLabel({ explicitLevel: "high", effectiveLevel: "medium", modelKnown: true })).toBe(
    "high",
  );
  expect(thinkingLabel({ effectiveLevel: "medium", modelKnown: true })).toBe("Default (medium)");
  expect(thinkingLabel({ effectiveLevel: null, modelKnown: true })).toBe("Default");
  expect(thinkingLabel({ effectiveLevel: "medium", modelKnown: false })).toBe("Unknown");
});
