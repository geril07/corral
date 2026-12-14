import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { createTestRun, sweepStaleRuns } from "./temp-root.ts";

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "corral-temp-root-test-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function fakeRun(root: string, name: string, metadata?: Record<string, unknown>): string {
  const dir = join(root, "runs", name);
  mkdirSync(dir, { recursive: true });
  if (metadata !== undefined) {
    writeFileSync(join(dir, "run.json"), `${JSON.stringify(metadata)}\n`);
  }
  return dir;
}

function backdate(dir: string, at: number): void {
  const date = new Date(at);
  utimesSync(dir, date, date);
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (child.pid === undefined) throw new Error("spawn returned no pid");
  return child.pid;
}

test("a run is a private directory with readable ownership", () => {
  const root = join(base, "root");
  const run = createTestRun("node", root);
  expect(lstatSync(root).mode & 0o777).toBe(0o700);
  expect(lstatSync(run.dir).mode & 0o777).toBe(0o700);
  const metadata: unknown = JSON.parse(readFileSync(join(run.dir, "run.json"), "utf8"));
  expect(metadata).toMatchObject({ suite: "node", pid: process.pid });
  run.remove();
  expect(existsSync(run.dir)).toBe(false);
});

test("refuses a symlinked root", () => {
  const target = join(base, "target");
  mkdirSync(target);
  const root = join(base, "root");
  symlinkSync(target, root);
  expect(() => createTestRun("node", root)).toThrow(/not a directory/);
  expect(() => sweepStaleRuns(root)).toThrow(/not a directory/);
});

test("sweeps dead owners and keeps live runs", () => {
  const root = join(base, "root");
  const old = Date.now() - 120_000;
  const live = createTestRun("node", root);
  backdate(live.dir, old);
  const dead = deadPid();
  const exited = fakeRun(root, `node-${dead}-0-aaaaaaaa`, {
    suite: "node",
    pid: dead,
    bootId: null,
    startTicks: null,
    startedAt: old,
  });
  backdate(exited, old);
  const staging = fakeRun(root, `.creating-node-${dead}-0-bbbbbbbb`);
  backdate(staging, old);
  sweepStaleRuns(root, { now: Date.now(), deadGraceMs: 0 });
  expect(existsSync(live.dir)).toBe(true);
  expect(existsSync(exited)).toBe(false);
  expect(existsSync(staging)).toBe(false);
  live.remove();
});

test.skipIf(
  !existsSync("/proc/sys/kernel/random/boot_id") && !existsSync(`/proc/${process.pid}/stat`),
)("sweeps a run recorded on another boot or with a reused pid", () => {
  const root = join(base, "root");
  const old = Date.now() - 120_000;
  const stale: string[] = [];
  if (existsSync("/proc/sys/kernel/random/boot_id")) {
    const dir = fakeRun(root, "web-1-0-cccccccc", {
      suite: "web",
      pid: process.pid,
      bootId: "00000000-0000-0000-0000-000000000000",
      startTicks: null,
      startedAt: old,
    });
    backdate(dir, old);
    stale.push(dir);
  }
  if (existsSync(`/proc/${process.pid}/stat`)) {
    const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const ticks = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19];
    if (ticks !== undefined) {
      const reused = String(Number(ticks) + 1);
      const dir = fakeRun(root, `node-${process.pid}-${reused}-dddddddd`, {
        suite: "node",
        pid: process.pid,
        bootId: null,
        startTicks: reused,
        startedAt: old,
      });
      backdate(dir, old);
      stale.push(dir);
    }
  }
  sweepStaleRuns(root, { now: Date.now(), deadGraceMs: 0 });
  for (const dir of stale) expect(existsSync(dir)).toBe(false);
});

test("keeps a recently dead run briefly so its children can exit", () => {
  const root = join(base, "root");
  const dead = deadPid();
  const dir = fakeRun(root, `node-${dead}-0-eeeeeeee`, {
    suite: "node",
    pid: dead,
    bootId: null,
    startTicks: null,
    startedAt: 0,
  });
  sweepStaleRuns(root, { now: Date.now(), deadGraceMs: 30_000 });
  expect(existsSync(dir)).toBe(true);
  sweepStaleRuns(root, { now: Date.now() + 60_000, deadGraceMs: 30_000 });
  expect(existsSync(dir)).toBe(false);
});
