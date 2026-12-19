import { expect, test } from "vite-plus/test";
import { workspaceMissingMessage } from "@corral/protocol/workspace";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import { WorkspaceMissingError } from "../files/errors.ts";
import { LaunchSpawnError } from "./errors.ts";
import { launchDiagnostic, launchFailureReason, redactLaunchError } from "./launch-diagnostics.ts";

const SECRET = "sk-diagnostic-sentinel-9c31";

test("an unexpected error is redacted against the referenced value before it can be shown or logged", () => {
  const redacted = redactLaunchError(new Error(`spawn failed while reading ${SECRET}`), [SECRET]);

  expect(redacted).toContain("spawn failed");
  expect(redacted).toContain("[redacted]");
  expect(redacted).not.toContain(SECRET);
  const error = new LaunchSpawnError("claude", redacted);
  expect(launchFailureReason(error)).not.toContain(SECRET);
  expect(launchDiagnostic(error)).not.toContain(SECRET);
});

test("every non-empty referenced value is redacted, including short, multiline and overlapping ones", () => {
  const multiline = "abc\ndef";
  const redacted = redactLaunchError(new Error(`value ${multiline} then abc and x`), [
    multiline,
    "abc",
    "x",
    "",
  ]);

  expect(redacted).not.toContain(multiline);
  expect(redacted).not.toContain("abc");
  expect(redacted).not.toContain("x");
  expect(redacted).toContain("[redacted]");
});

test("an unknown error keeps a safe name and OS code without quoting its message", () => {
  const error = Object.assign(new Error(`boom ${SECRET}`), { name: "SpawnError", code: "EMFILE" });
  const reason = launchFailureReason(error);

  expect(reason).toContain("SpawnError");
  expect(reason).toContain("EMFILE");
  expect(reason).not.toContain(SECRET);
  expect(reason).not.toContain("see the server log");
  expect(launchDiagnostic(error)).not.toContain(SECRET);
});

test("a workspace gone from disk is its named sentence, not a generic launch failure", () => {
  const path = "/data/worktrees/app/fix-login";
  const error = new WorkspaceMissingError(path, "claude");

  expect(launchFailureReason(error)).toBe(workspaceMissingMessage(path));
  expect(launchFailureReason(error)).not.toContain("could not be launched");
  const diagnostic = launchDiagnostic(error);
  expect(diagnostic).toContain("WorkspaceMissingError");
  expect(diagnostic).toContain(workspaceMissingMessage(path));
  expect(diagnostic).not.toMatch(/chdir|ENOENT/);
});

test("a missing stored secret names the secret and profile, and never a value", () => {
  const error = new MissingSecretRefError("work", "github-token");

  expect(launchFailureReason(error)).toBe(
    "the server has no stored secret github-token for profile work",
  );
  expect(launchDiagnostic(error)).toBe(
    "Error: the server has no stored secret github-token for profile work",
  );

  const anonymous = new MissingSecretRefError(null, "github-token");
  expect(launchFailureReason(anonymous)).toBe("the server has no stored secret github-token");
});
