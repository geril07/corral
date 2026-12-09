import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { resolve, sep } from "node:path";
import { MAX_SECRET_VALUE_BYTES, isValidSecretName } from "@corral/protocol/secrets";
import { writeFileAtomic } from "../storage/atomic-write.ts";

export class SecretInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretInvalidError";
  }
}

/** What a launch needs from the store: the value, or a digest to fold into a profile revision. */
export interface SecretReader {
  get(name: string): string | undefined;
  sha256(name: string): string | undefined;
}

/**
 * Host-local secret files under `<dataDir>/secrets/`. A value is written exactly as given and read
 * back the same way; no error, listing or reply ever contains one.
 */
export class SecretStore implements SecretReader {
  readonly #secretsDir: string;

  constructor(secretsDir: string) {
    this.#secretsDir = resolve(secretsDir);
  }

  list(): string[] {
    let entries;
    try {
      entries = readdirSync(this.#secretsDir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".bin"))
      .map((entry) => entry.name.slice(0, -".bin".length))
      .filter(isValidSecretName)
      .toSorted();
  }

  get(name: string): string | undefined {
    const path = this.#path(name);
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if (isEnoent(error)) return undefined;
      throw error;
    }
  }

  sha256(name: string): string | undefined {
    const path = this.#path(name);
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      if (isEnoent(error)) return undefined;
      throw error;
    }
    return createHash("sha256").update(bytes).digest("hex");
  }

  set(name: string, value: string): void {
    const path = this.#path(name);
    validateValue(value);
    mkdirSync(this.#secretsDir, { recursive: true, mode: 0o700 });
    // mkdir's mode applies only to a directory it creates; an existing loose one stays loose.
    chmodSync(this.#secretsDir, 0o700);
    writeFileAtomic(path, value, { mode: 0o600, dirMode: 0o700 });
  }

  delete(name: string): boolean {
    const path = this.#path(name);
    try {
      unlinkSync(path);
      return true;
    } catch (error) {
      if (isEnoent(error)) return false;
      throw error;
    }
  }

  #path(name: string): string {
    if (!isValidSecretName(name)) throw new SecretInvalidError("invalid secret name");
    const path = resolve(this.#secretsDir, `${name}.bin`);
    if (!path.startsWith(`${this.#secretsDir}${sep}`)) {
      throw new SecretInvalidError("invalid secret name");
    }
    return path;
  }
}

function validateValue(value: string): void {
  if (value.length === 0) throw new SecretInvalidError("a secret value is empty");
  if (value.includes("\0")) throw new SecretInvalidError("a secret value contains a NUL byte");
  // Multiline values such as PEM keys are ordinary bytes; only NUL and the size cap are refused.
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
    throw new SecretInvalidError(
      `a secret value may hold at most ${MAX_SECRET_VALUE_BYTES} bytes of UTF-8`,
    );
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
