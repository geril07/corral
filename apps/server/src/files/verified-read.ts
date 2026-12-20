import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  FileChangedError,
  FileNotFoundError,
  FileTooLargeError,
  FileUnreadableError,
} from "./errors.ts";
import { ioErrorCode, type WorkspaceEntry } from "./file-access.ts";

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

/**
 * Reads the bytes of an entry `resolveWorkspaceEntry` just proved is inside the workspace, and
 * makes the read *the same inode* the check saw. Resolving and reading are two moments: between
 * them the path can be replaced by a symlink to a file outside the workspace or by another file,
 * and a plain `readFile(entry.absolutePath)` would serve bytes the allow-list never approved.
 *
 * `O_NOFOLLOW` refuses a symlink in the path's place, `O_NONBLOCK` prevents blocking if the path
 * was swapped with a FIFO before `fstat` runs, and `fstat` on the open handle must report
 * the `dev`/`ino` the resolving `stat` did. `O_NOFOLLOW` is 0 on platforms without it, where the
 * inode check alone is the anchor. The size is read from that handle too, so the bound applies to
 * the bytes actually read and not to the length the earlier `stat` happened to see.
 */
export async function readVerifiedBytes(entry: WorkspaceEntry, limit: number): Promise<Buffer> {
  let handle;
  try {
    handle = await open(entry.absolutePath, OPEN_FLAGS);
  } catch (error) {
    const code = ioErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") throw new FileNotFoundError(entry.relativePath);
    // A symlink where the checked file was: the check did not approve its target.
    if (code === "ELOOP") throw new FileChangedError(entry.relativePath);
    throw new FileUnreadableError(entry.relativePath);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino) {
      throw new FileChangedError(entry.relativePath);
    }
    if (info.size > limit) throw new FileTooLargeError(entry.relativePath, info.size, limit);
    const bytes = await handle.readFile();
    if (bytes.byteLength > limit) {
      throw new FileTooLargeError(entry.relativePath, bytes.byteLength, limit);
    }
    return bytes;
  } catch (error) {
    throw error instanceof FileTooLargeError || error instanceof FileChangedError
      ? error
      : new FileUnreadableError(entry.relativePath);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface VerifiedPrefix {
  /** At most the requested number of leading bytes of the same inode. */
  bytes: Buffer;
  /** The file's full size in bytes from the verified handle. */
  size: number;
  mtimeMs: number;
}

/**
 * Reads the leading bytes of the same inode {@link readVerifiedBytes} anchors to, without refusing
 * a file larger than the cap: the caller truncates its preview instead. A file replaced between
 * resolution and read is still refused.
 */
export async function readVerifiedPrefix(
  entry: WorkspaceEntry,
  maxBytes: number,
): Promise<VerifiedPrefix> {
  let handle;
  try {
    handle = await open(entry.absolutePath, OPEN_FLAGS);
  } catch (error) {
    const code = ioErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") throw new FileNotFoundError(entry.relativePath);
    if (code === "ELOOP") throw new FileChangedError(entry.relativePath);
    throw new FileUnreadableError(entry.relativePath);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino) {
      throw new FileChangedError(entry.relativePath);
    }
    const length = Math.max(0, Math.min(info.size, maxBytes));
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one sequential read at a time on the verified handle.
      const { bytesRead } = await handle.read(bytes, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      bytes: offset === length ? bytes : bytes.subarray(0, offset),
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  } catch (error) {
    throw error instanceof FileChangedError ? error : new FileUnreadableError(entry.relativePath);
  } finally {
    await handle.close().catch(() => undefined);
  }
}
