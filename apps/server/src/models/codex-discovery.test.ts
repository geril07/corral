import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { codexCatalogSupport } from "../agents/codex-version.ts";
import { readCodexCatalog } from "./codex-discovery.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "corral-codex-deadline-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function writeScript(name: string, body: string): Promise<string> {
  const path = join(root, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o700);
  return path;
}

test("codexCatalogSupport respects a shorter timeout budget", async () => {
  const command = await writeScript("slow-codex", "sleep 2\necho 'codex-cli 0.166.0'");
  const start = Date.now();
  const support = await codexCatalogSupport(command, {}, { timeoutMs: 120 });
  const elapsed = Date.now() - start;
  expect(support.supported).toBe(false);
  expect(elapsed).toBeLessThan(1_500);
});

test("readCodexCatalog stops before spawning app-server when --version uses the probe deadline", async () => {
  const log = join(root, "args.log");
  const command = await writeScript(
    "budget-codex",
    `echo "$1" >> "${log}"\nif [ "$1" = "--version" ]; then\n  sleep 0.25\n  echo "codex-cli 0.166.0"\n  exit 0\nfi\nsleep 2`,
  );
  const active = new Set<() => Promise<void>>();
  await expect(
    readCodexCatalog(
      {
        kind: "codex",
        command,
        args: [],
        cwd: root,
        env: {},
        model: null,
        provider: null,
        recordDir: join(root, "records"),
        timeoutMs: 200,
        sensitiveValues: [],
      },
      active,
    ),
  ).rejects.toThrow(/unsupported Codex version|Codex metadata timed out/);
  const calls = (await readFile(log, "utf8")).trim().split("\n");
  expect(calls).toEqual(["--version"]);
  expect(active.size).toBe(0);
});
