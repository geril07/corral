import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { fakeCliScript } from "../../server/test/fake-cli-script.ts";
import { testRunSubdir } from "../../../test/temp-root.ts";

// The Vite config and the global setup load this module separately in one process, so paths
// resolve from the run directory the global setup assigns rather than module state.
const issueRoot = () => testRunSubdir("issue-clis");
const logFile = () => join(issueRoot(), "calls.jsonl");

/**
 * Writes fake `gh` and `glab` executables and puts them first on the server's PATH, so no browser
 * test can reach a real host or login. The scripts log argv/cwd and answer from
 * `FAKE_ISSUE_RESPONSE` (or `FAKE_ISSUE_RESPONSE_FILE`).
 */
export function createFakeIssueCliBin(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  writeFake(binDir, "gh");
  writeFake(binDir, "glab");
}

export function useFakeIssueClis() {
  const root = issueRoot();
  const bin = join(root, "bin");
  const noIssueClis = join(root, "no-issue-clis");
  createFakeIssueCliBin(bin);
  mkdirSync(noIssueClis, { recursive: true });
  // A PATH for "the CLI is missing" that still lets git create a plain task.
  for (const command of ["git", "sh", "node"]) {
    const found = findOnPath(command, process.env["PATH"]);
    if (found !== undefined) symlinkSync(found, join(noIssueClis, command));
  }
  const originalPath = process.env["PATH"] ?? "";
  process.env["PATH"] = `${bin}${delimiter}${originalPath}`;
  process.env["FAKE_ISSUE_PATH"] = process.env["PATH"];
  process.env["FAKE_ISSUE_NO_CLI_PATH"] = noIssueClis;
  process.env["FAKE_ISSUE_LOG"] = logFile();
  process.env["FAKE_ISSUE_MODE"] = "ok";
  process.env["FAKE_ISSUE_RESPONSE"] = "";
  process.env["FAKE_ISSUE_STDERR"] = "";
  process.env["FAKE_ISSUE_EXIT"] = "1";
  // Pull-request answers; a browser test overrides them through `setServerEnv`.
  process.env["FAKE_PR_URL"] = "https://forge.invalid/acme/app/pull/7";
  process.env["FAKE_PR_VIEW"] = "";
  process.env["FAKE_PR_CHECKS"] = "[]";
}

export function issueCliCalls(): unknown[] {
  const path = logFile();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
}

export function clearIssueCliCalls(): void {
  rmSync(logFile(), { force: true });
}

/** `missing`: git, sh and node only; `with`: the fake gh/glab are first. */
export function issueCliPath(_context: unknown, kind: "missing" | "with"): string {
  const value = process.env[kind === "missing" ? "FAKE_ISSUE_NO_CLI_PATH" : "FAKE_ISSUE_PATH"];
  if (value === undefined) throw new Error("the browser test global setup did not run");
  return value;
}

function writeFake(binDir: string, command: "gh" | "glab"): void {
  writeFileSync(join(binDir, command), fakeCliScript(command), { mode: 0o755 });
}

function findOnPath(command: string, pathVariable: string | undefined): string | undefined {
  for (const directory of (pathVariable ?? "").split(delimiter)) {
    if (directory === "") continue;
    const candidate = join(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep looking.
    }
  }
  return undefined;
}
