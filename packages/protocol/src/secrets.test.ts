import { expect, test } from "vite-plus/test";
import { MAX_SECRET_VALUE_BYTES, isValidSecretName } from "./secrets.ts";

test("a secret name is a safe file name: no separators, no leading dot or dash, at most 64 chars", () => {
  for (const name of ["a", "A1", "work-anthropic-key", "key.v2", "KEY_1", "x".repeat(64)]) {
    expect(isValidSecretName(name)).toBe(true);
  }
  for (const name of [
    "",
    "../foo",
    "a/b",
    "a\\b",
    ".hidden",
    "-dash",
    "_under",
    ".",
    "..",
    "with space",
    "x".repeat(65),
    "trailing\n",
  ]) {
    expect(isValidSecretName(name)).toBe(false);
  }
});

test("the value cap is 16 KiB of UTF-8", () => {
  expect(MAX_SECRET_VALUE_BYTES).toBe(16384);
});
