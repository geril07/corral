import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { writeFileAtomic } from "./atomic-write.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "corral-atomic-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const temporaryFiles = (parent: string) =>
  readdirSync(parent).filter((name) => name.endsWith(".tmp"));

test("a write creates missing parents, lands the bytes and leaves no temp file", () => {
  const target = join(dir, "nested", "settings.json");
  writeFileAtomic(target, '{"a":1}\n');

  expect(readFileSync(target, "utf8")).toBe('{"a":1}\n');
  expect(statSync(target).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
  expect(temporaryFiles(join(dir, "nested"))).toEqual([]);
});

test("a second write replaces the file instead of appending to it", () => {
  const target = join(dir, "data.bin");
  writeFileSync(target, "old and longer");
  writeFileAtomic(target, new Uint8Array([0, 1, 2, 3]));

  expect(readFileSync(target)).toEqual(Buffer.from([0, 1, 2, 3]));
  expect(temporaryFiles(dir)).toEqual([]);
});

test("the caller may set the file and directory modes", () => {
  const target = join(dir, "private", "secret.bin");
  writeFileAtomic(target, "value", { mode: 0o640, dirMode: 0o750 });

  expect(statSync(target).mode & 0o777).toBe(0o640);
  expect(statSync(join(dir, "private")).mode & 0o777).toBe(0o750);
});

test("a failed rename removes its temp file and leaves the target alone", () => {
  const target = join(dir, "target");
  mkdirSync(target);
  writeFileSync(join(target, "keep"), "keep");

  expect(() => writeFileAtomic(target, "replacement")).toThrow(/EISDIR|ENOTDIR|ENOTEMPTY/);
  expect(readFileSync(join(target, "keep"), "utf8")).toBe("keep");
  expect(temporaryFiles(dir)).toEqual([]);
});
