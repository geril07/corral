import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A run's directory, for fixture modules loaded before the coordinator assigns it. */
export const TEST_RUN_DIR_ENV = "CORRAL_TEST_RUN_DIR";

const RUNS_DIR = "runs";
const METADATA_FILE = "run.json";
const CREATING_PREFIX = ".creating-";
// A dead owner's descendants may still be shutting down and writing; a later sweep takes the run.
const DEAD_GRACE_MS = 30_000;
const RUN_NAME = /^(?:\.creating-)?([a-z]+)-(\d+)-(\d+)-([0-9a-f]+)$/;

export interface TestRun {
  /** The run's directory; only its creator deletes it. */
  dir: string;
  /** Deletes the run and everything inside it; idempotent. */
  remove(): void;
}

export interface SweepOptions {
  /** Injectable clock for tests. */
  now?: number;
  deadGraceMs?: number;
}

interface Owner {
  pid: number;
  bootId: string | null;
  startTicks: string | null;
}

interface RunMetadata extends Owner {
  suite: string;
  startedAt: number;
}

function defaultRootPath(): string {
  return join(realpathSync(tmpdir()), `corral-test-${process.getuid?.() ?? 0}`);
}

function ensureRoot(root: string): void {
  let stats: Stats;
  try {
    stats = lstatSync(root);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    stats = lstatSync(root);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${root} is not a directory; remove it before running tests`);
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(`${root} belongs to another user; remove it before running tests`);
  }
  if ((stats.mode & 0o777) !== 0o700) chmodSync(root, 0o700);
}

function currentBootId(): string | null {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

function processStartTicks(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name may contain spaces and parentheses; every field after the last `)` is
    // fixed: field 3 is the first, so field 22 (the start time in clock ticks) is index 19.
    const fields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function currentOwner(pid = process.pid): Owner {
  return { pid, bootId: currentBootId(), startTicks: processStartTicks(pid) };
}

function readMetadata(dir: string): RunMetadata | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, METADATA_FILE), "utf8"));
    const suite = field(parsed, "suite");
    const pid = field(parsed, "pid");
    const bootId = field(parsed, "bootId");
    const startTicks = field(parsed, "startTicks");
    const startedAt = field(parsed, "startedAt");
    if (
      typeof suite !== "string" ||
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      (typeof bootId !== "string" && bootId !== null) ||
      (typeof startTicks !== "string" && startTicks !== null) ||
      typeof startedAt !== "number"
    ) {
      return null;
    }
    return { suite, pid, bootId, startTicks, startedAt };
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;
}

/** Ownership recovered from a run name when a creator died before publishing its metadata. */
function ownerFromName(name: string): (Owner & { suite: string }) | null {
  const match = RUN_NAME.exec(name);
  if (match === null) return null;
  const [, suite, pidText, ticksText] = match;
  if (suite === undefined || pidText === undefined || ticksText === undefined) return null;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { suite, pid, bootId: null, startTicks: ticksText === "0" ? null : ticksText };
}

function ownerIsDead(owner: Owner): boolean {
  const bootId = currentBootId();
  if (owner.bootId !== null && bootId !== null && owner.bootId !== bootId) return true;
  let state: "alive" | "dead" | "unknown";
  try {
    process.kill(owner.pid, 0);
    state = "alive";
  } catch (error) {
    if (isErrno(error, "ESRCH")) state = "dead";
    // EPERM: the process exists but belongs to another user.
    else if (isErrno(error, "EPERM")) state = "alive";
    else state = "unknown";
  }
  if (state === "dead") return true;
  if (state === "unknown") return false;
  if (owner.startTicks !== null) {
    const ticks = processStartTicks(owner.pid);
    // A different start time means the pid was reused by another process.
    if (ticks !== null && ticks !== owner.startTicks) return true;
  }
  return false;
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function isRemovalRace(error: unknown): boolean {
  return isErrno(error, "ENOENT") || isErrno(error, "EBUSY") || isErrno(error, "ENOTEMPTY");
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/**
 * Creates a private root for this test run under the canonical temporary directory. The root is
 * fixed per user rather than unique, so the next run can reclaim runs whose owner died.
 */
export function createTestRun(suite: string, root = defaultRootPath()): TestRun {
  ensureRoot(root);
  const runsDir = join(root, RUNS_DIR);
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const owner = currentOwner();
  const name = `${suite}-${owner.pid}-${owner.startTicks ?? "0"}-${randomBytes(4).toString("hex")}`;
  const staging = join(runsDir, `${CREATING_PREFIX}${name}`);
  const dir = join(runsDir, name);
  mkdirSync(staging, { mode: 0o700 });
  try {
    const metadata: RunMetadata = { suite, ...owner, startedAt: Date.now() };
    writeFileSync(join(staging, METADATA_FILE), `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
    // Publishing by rename means a visible run always carries readable ownership.
    renameSync(staging, dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  let removed = false;
  return {
    dir,
    remove() {
      if (removed) return;
      removed = true;
      removeDir(dir);
    },
  };
}

/**
 * Removes runs whose recorded owner is positively gone: another boot, an exited pid, or a pid
 * whose start time changed. Age never overrides liveness, so a long live run is never taken.
 */
export function sweepStaleRuns(root = defaultRootPath(), options: SweepOptions = {}): void {
  // Validate the root before anything inside it can be deleted.
  ensureRoot(root);
  const runsDir = join(root, RUNS_DIR);
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  const now = options.now ?? Date.now();
  const grace = options.deadGraceMs ?? DEAD_GRACE_MS;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const dir = join(runsDir, entry.name);
    const owner = readMetadata(dir) ?? ownerFromName(entry.name);
    if (owner === null || !ownerIsDead(owner)) continue;
    let stats: Stats;
    try {
      stats = lstatSync(dir);
    } catch (error) {
      if (isErrno(error, "ENOENT")) continue;
      throw error;
    }
    if (now - stats.mtimeMs < grace) continue;
    try {
      removeDir(dir);
    } catch (error) {
      if (!isRemovalRace(error)) throw error;
    }
  }
}

/** A directory inside the current run, assigned by the suite's global setup. */
export function testRunSubdir(name: string): string {
  const dir = process.env[TEST_RUN_DIR_ENV];
  if (dir === undefined || dir === "") {
    throw new Error(`the test global setup did not assign ${TEST_RUN_DIR_ENV}`);
  }
  return join(dir, name);
}
