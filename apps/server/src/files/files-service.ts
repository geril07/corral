import {
  FILE_PREVIEW_LIMITS,
  type FileBytes,
  type FileMedia,
  type FileResolution,
  type FileScope,
  type FileSearchOutput,
  type FileSearchScope,
  type FileTarget,
  type FileText,
  type Project,
  type Task,
  type TerminalSize,
} from "@corral/protocol/rpc";
import { isExecutable } from "../agents/executable-lookup.ts";
import { SessionNotFoundError } from "../sessions/errors.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { WorkspaceChangedError } from "../tasks/errors.ts";
import type { TerminalRegistry } from "../terminals/terminal-registry.ts";
import { editorSources, editorUnsetReason, resolveEditorCommand } from "./editor-command.ts";
import {
  EditorNotFoundError,
  EditorUnsetError,
  FileIsDirectoryError,
  FileOutsideWorkspaceError,
  FileTooLargeError,
  FileTypeUnsupportedError,
} from "./errors.ts";
import { resolveWorkspaceEntry, type WorkspaceEntry } from "./file-access.ts";
import { readVerifiedBytes, readVerifiedPrefix } from "./verified-read.ts";
import { WorkspaceFileSearch, type WorkspaceFileSearchOptions } from "./workspace-file-search.ts";

/** Full text reads stop here; `files.read` keeps its media-only preview bounds. */
export const FILE_TEXT_MAX_BYTES = 1024 * 1024;
/** The leading slice a binary check inspects for a NUL byte. */
const FILE_TEXT_SNIFF_BYTES = 8 * 1024;

function textLineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Drops a trailing incomplete UTF-8 sequence when a newline-less file was cut at a byte cap. */
function trimTrailingIncompleteUtf8(bytes: Buffer): Buffer {
  if (bytes.length === 0) return bytes;
  let index = bytes.length - 1;
  while (index >= 0 && bytes.length - 1 - index < 3 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1;
  }
  if (index < 0) return bytes;
  const lead = bytes[index]!;
  if (lead < 0x80) return bytes;
  const expected =
    (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
  if (expected > 0 && bytes.length - index < expected) return bytes.subarray(0, index);
  return bytes;
}

export interface FilesServiceOptions {
  tasks: { get(id: string): Task };
  sessions: SessionStore;
  projects: { get(id: string): Project };
  terminals: TerminalRegistry;
  /** The effective config, read on every call so editing `editor.command` applies without a restart. */
  config: { editorCommand(): string };
  /** Where `$VISUAL`/`$EDITOR` come from; tests pass their own, the server passes its own. */
  env?: Readonly<Record<string, string | undefined>>;
  /** File-search index bounds and test seams. */
  fileSearch?: WorkspaceFileSearchOptions | undefined;
}

/** Whether `files.read` will serve this entry: a file, of a media kind, within the preview bound. */
function previewable(kind: WorkspaceEntry["kind"], media: FileMedia | undefined, size: number) {
  return kind === "file" && media !== undefined && size <= FILE_PREVIEW_LIMITS[media];
}

function target(entry: WorkspaceEntry): FileTarget {
  return {
    requested: entry.relativePath,
    path: entry.relativePath,
    name: entry.name,
    kind: entry.kind,
    size: entry.size,
    media: entry.media ?? null,
    mime: entry.mime ?? null,
    previewable: previewable(entry.kind, entry.media, entry.size),
  };
}

/**
 * The server's read side of chat's local links (`packages/protocol/src/rpc.ts`, `files`). Every
 * entry point resolves through `resolveWorkspaceEntry`, so the allow-list, `realpath` and the size
 * and type bounds are one implementation and no procedure can skip one of them.
 */
export class FilesService {
  readonly #tasks: FilesServiceOptions["tasks"];
  readonly #sessions: SessionStore;
  readonly #projects: FilesServiceOptions["projects"];
  readonly #terminals: TerminalRegistry;
  readonly #config: FilesServiceOptions["config"];
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #search: WorkspaceFileSearch;

  constructor(options: FilesServiceOptions) {
    this.#tasks = options.tasks;
    this.#sessions = options.sessions;
    this.#projects = options.projects;
    this.#terminals = options.terminals;
    this.#config = options.config;
    this.#env = options.env ?? process.env;
    this.#search = new WorkspaceFileSearch(options.fileSearch);
  }

  #scopeTarget(scope: FileScope): { cwd: string; taskId: string } {
    if ("taskId" in scope) {
      const task = this.#tasks.get(scope.taskId);
      if (task.workspaceRevision !== scope.workspaceRevision) throw new WorkspaceChangedError();
      return { cwd: task.workspacePath, taskId: task.id };
    }
    const session = this.#sessions.get(scope.sessionId);
    if (session === undefined) throw new SessionNotFoundError(scope.sessionId);
    return { cwd: session.launchCwd, taskId: session.taskId };
  }

  #root(scope: FileScope): string {
    return this.#scopeTarget(scope).cwd;
  }

  #searchRoot(scope: FileSearchScope): string {
    if ("taskId" in scope) {
      const task = this.#tasks.get(scope.taskId);
      if (task.workspaceRevision !== scope.workspaceRevision) throw new WorkspaceChangedError();
      return task.workspacePath;
    }
    if ("sessionId" in scope) {
      const session = this.#sessions.get(scope.sessionId);
      if (session === undefined) throw new SessionNotFoundError(scope.sessionId);
      return session.launchCwd;
    }
    return this.#projects.get(scope.projectId).path;
  }

  async search(scope: FileSearchScope, query: string, limit?: number): Promise<FileSearchOutput> {
    return this.#search.search(this.#searchRoot(scope), query, limit);
  }

  /** Clears cached search indexes for one workspace root (or all roots). */
  async invalidateSearchIndex(rootPath?: string): Promise<void> {
    await this.#search.invalidate(rootPath);
  }

  /**
   * Resolves candidates in one pass. A path outside the workspace and a path that is not there are
   * answers, not failures: the renderer leaves that text plain, and a lookup of `/etc/passwd` in a
   * message is not an error the user must read.
   */
  async resolve(scope: FileScope, paths: readonly string[]): Promise<FileResolution[]> {
    const root = this.#root(scope);
    return Promise.all(
      paths.map(async (requested): Promise<FileResolution> => {
        try {
          const entry = await resolveWorkspaceEntry(root, requested);
          return { status: "ok", target: { ...target(entry), requested } };
        } catch (error) {
          if (error instanceof FileOutsideWorkspaceError) return { status: "outside", requested };
          return { status: "missing", requested };
        }
      }),
    );
  }

  /** One previewable file's bytes: bounded by `FILE_PREVIEW_LIMITS`, base64, no streaming. */
  async read(scope: FileScope, path: string): Promise<FileBytes> {
    const entry = await resolveWorkspaceEntry(this.#root(scope), path);
    if (entry.kind !== "file") throw new FileIsDirectoryError(path);
    if (entry.media === undefined || entry.mime === undefined)
      throw new FileTypeUnsupportedError(path);
    const limit = FILE_PREVIEW_LIMITS[entry.media];
    // Refuse early with the resolved size; `readVerifiedBytes` bounds the bytes it actually reads.
    if (entry.size > limit) throw new FileTooLargeError(path, entry.size, limit);
    const bytes = await readVerifiedBytes(entry, limit);
    return {
      path: entry.relativePath,
      name: entry.name,
      media: entry.media,
      mime: entry.mime,
      size: bytes.byteLength,
      bytes: bytes.toString("base64"),
    };
  }

  /** One text file's preview text, bounded by `FILE_TEXT_MAX_BYTES` and cut at a line boundary. */
  async readText(scope: FileScope, path: string): Promise<FileText> {
    const entry = await resolveWorkspaceEntry(this.#root(scope), path);
    if (entry.kind !== "file") throw new FileIsDirectoryError(path);
    const prefix = await readVerifiedPrefix(entry, FILE_TEXT_MAX_BYTES);
    const sniffEnd = Math.min(prefix.bytes.byteLength, FILE_TEXT_SNIFF_BYTES);
    const binary = prefix.bytes.subarray(0, sniffEnd).includes(0);
    if (binary) {
      return {
        path: entry.relativePath,
        name: entry.name,
        size: prefix.size,
        binary: true,
        truncated: false,
        lineCount: 0,
        text: null,
        mtimeMs: prefix.mtimeMs,
      };
    }
    const truncated = prefix.size > FILE_TEXT_MAX_BYTES;
    let bytes = prefix.bytes;
    if (truncated) {
      const lastNewline = bytes.lastIndexOf(0x0a);
      if (lastNewline >= 0) bytes = bytes.subarray(0, lastNewline + 1);
      else bytes = trimTrailingIncompleteUtf8(bytes);
    }
    const text = bytes.toString("utf8");
    return {
      path: entry.relativePath,
      name: entry.name,
      size: prefix.size,
      binary: false,
      truncated,
      lineCount: textLineCount(text),
      text,
      mtimeMs: prefix.mtimeMs,
    };
  }

  /**
   * Runs the user's editor on a workspace file in the source directory: a terminal editor needs a
   * PTY, and a GUI editor exits quickly and cleans up its tab automatically.
   */
  async openEditor(
    scope: FileScope,
    path: string,
    position: { line?: number | undefined; column?: number | undefined; size: TerminalSize },
  ): Promise<{ terminalId: string }> {
    const { cwd, taskId } = this.#scopeTarget(scope);
    const entry = await resolveWorkspaceEntry(cwd, path);
    if (entry.kind !== "file") throw new FileIsDirectoryError(path);
    const sources = editorSources(this.#config.editorCommand(), this.#env);
    const resolved = resolveEditorCommand(sources, {
      file: entry.absolutePath,
      line: position.line,
      column: position.column,
    });
    if (resolved === undefined || "problem" in resolved) {
      throw new EditorUnsetError(editorUnsetReason(sources, resolved));
    }
    const { command, args } = resolved;
    if (!isExecutable(command, this.#env["PATH"])) throw new EditorNotFoundError(command);
    const info = this.#terminals.create({ taskId, command, args, cwd, size: position.size });
    return { terminalId: info.id };
  }
}
