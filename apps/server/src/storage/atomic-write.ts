import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Writes `data` to `filePath` so a reader sees either the old bytes or the new ones. The temp file
 * is a sibling of the target, so `renameSync` stays on one filesystem and is the atomic step.
 */
export function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  options?: { mode?: number; dirMode?: number },
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: options?.dirMode ?? 0o700 });

  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const mode = options?.mode ?? 0o600;

  let fd: number | undefined;
  try {
    fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The original failure is the one worth reporting.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file may never have been created.
    }
    throw error;
  }
}
