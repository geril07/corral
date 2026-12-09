import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { SecretInvalidError, SecretStore } from "./secret-store.ts";

let dataDir: string;
let secretsDir: string;
let store: SecretStore;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-secrets-"));
  secretsDir = join(dataDir, "secrets");
  store = new SecretStore(secretsDir);
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

function errorFrom(run: () => void): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected the call to throw");
}

test("set writes a 0600 file in a 0700 directory and get returns the exact value", () => {
  store.set("work-token", "s3cret");

  expect(statSync(join(secretsDir, "work-token.bin")).mode & 0o777).toBe(0o600);
  expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(secretsDir, "work-token.bin"), "utf8")).toBe("s3cret");
  expect(store.get("work-token")).toBe("s3cret");
});

test("a pre-existing loose secrets directory is hardened on the next set", () => {
  mkdirSync(secretsDir, { recursive: true });
  chmodSync(secretsDir, 0o755);

  store.set("token", "value");

  expect(statSync(secretsDir).mode & 0o777).toBe(0o700);
});

test("a multiline PEM value round-trips byte for byte, newlines included", () => {
  const pem =
    "-----BEGIN PRIVATE KEY-----\r\nMIIEvQIBADANBg\r\nkqhkiG9w0BAQEFAASC\r\n-----END PRIVATE KEY-----\n";

  store.set("pem", pem);

  expect(store.get("pem")).toBe(pem);
  expect(readFileSync(join(secretsDir, "pem.bin"), "utf8")).toBe(pem);
});

test("the value cap is 16384 UTF-8 bytes, so a multi-byte value is capped by bytes", () => {
  const exactly = "é".repeat(8192);
  expect(Buffer.byteLength(exactly, "utf8")).toBe(16384);
  store.set("exact", exactly);
  expect(store.get("exact")).toBe(exactly);

  expect(() => store.set("over", `${exactly}é`)).toThrow(SecretInvalidError);
  expect(() => store.set("ascii-over", "a".repeat(16385))).toThrow(SecretInvalidError);
});

test("an empty or NUL-containing value is refused and the error never echoes the value", () => {
  expect(() => store.set("empty", "")).toThrow(SecretInvalidError);

  const value = "do-not-log-me\0";
  const error = errorFrom(() => store.set("nul", value));

  expect(error).toBeInstanceOf(SecretInvalidError);
  expect(error.message).not.toContain("do-not-log-me");
  expect(store.get("nul")).toBeUndefined();
});

test("invalid names are refused and never resolve outside the secrets directory", () => {
  for (const name of ["", "../escape", ".hidden", "a/b", "a\\b", "-lead", "x".repeat(65)]) {
    expect(() => store.set(name, "value")).toThrow(SecretInvalidError);
    expect(() => store.get(name)).toThrow(SecretInvalidError);
    expect(() => store.delete(name)).toThrow(SecretInvalidError);
  }
  expect(existsSync(join(dataDir, "escape.bin"))).toBe(false);
  expect(existsSync(join(dataDir, ".hidden.bin"))).toBe(false);
});

test("list sorts valid .bin names and ignores other entries", () => {
  store.set("zeta", "z");
  store.set("alpha", "a");
  writeFileSync(join(secretsDir, "notes.txt"), "not a secret");
  mkdirSync(join(secretsDir, "nested.bin"));

  expect(store.list()).toEqual(["alpha", "zeta"]);
});

test("a missing secrets directory lists nothing and reads as undefined", () => {
  expect(store.list()).toEqual([]);
  expect(store.get("absent")).toBeUndefined();
  expect(store.sha256("absent")).toBeUndefined();
});

test("sha256 digests the raw bytes and is absent for a missing secret", () => {
  store.set("token", "s3cret");

  const digest = createHash("sha256").update("s3cret").digest("hex");
  expect(store.sha256("token")).toBe(digest);
  expect(digest).toHaveLength(64);
  expect(digest).toBe(digest.toLowerCase());
});

test("delete reports whether it removed a file", () => {
  store.set("token", "value");

  expect(store.delete("token")).toBe(true);
  expect(store.delete("token")).toBe(false);
  expect(existsSync(join(secretsDir, "token.bin"))).toBe(false);
});
