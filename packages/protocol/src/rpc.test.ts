import { expect, test } from "vite-plus/test";
import { CreateTaskInput, MAX_TASK_PROMPT, Session } from "./rpc.ts";

const utf8 = (text: string) => new TextEncoder().encode(text).length;
const creating = (prompt: string) => ({
  projectId: "p",
  prompt,
  workspace: { type: "main-worktree" as const },
});
const namingFrom = (workspace: unknown) => ({
  projectId: "p",
  title: "Named",
  workspace,
});

test("a task prompt is capped by its UTF-8 bytes, not by its characters", () => {
  // 32 000 characters, 64 000 UTF-16 units — under the old character count — but 128 000 bytes of
  // UTF-8: an astral character costs four, and the argv limit the cap protects counts bytes.
  const astral = "🚀".repeat(32_000);
  expect(astral.length).toBeLessThan(MAX_TASK_PROMPT);
  expect(utf8(astral)).toBeGreaterThan(MAX_TASK_PROMPT);

  const refused = CreateTaskInput.safeParse(creating(astral));

  expect(refused.success).toBe(false);
  expect(refused.error?.issues[0]?.message).toContain(`${MAX_TASK_PROMPT} bytes`);
});

test("a prompt up to the byte limit is accepted, one byte over is not, and padding does not count", () => {
  const atLimit = "a".repeat(MAX_TASK_PROMPT);

  expect(CreateTaskInput.safeParse(creating(atLimit)).success).toBe(true);
  expect(CreateTaskInput.safeParse(creating(`${atLimit}a`)).success).toBe(false);
  // Trimmed before the check: the spaces are gone, so the same prompt still fits.
  expect(CreateTaskInput.safeParse(creating(`  ${atLimit}  `)).success).toBe(true);

  // Two bytes per character: half as many characters reach the same limit.
  const twoByte = "é".repeat(MAX_TASK_PROMPT / 2);
  expect(utf8(twoByte)).toBe(MAX_TASK_PROMPT);
  expect(CreateTaskInput.safeParse(creating(twoByte)).success).toBe(true);
  expect(CreateTaskInput.safeParse(creating(`${twoByte}é`)).success).toBe(false);
});

test("a prompt-free create is allowed only as an explicit terminal launch", () => {
  const terminal = {
    projectId: "p",
    agent: { kind: "claude" as const, view: "terminal" as const },
    workspace: { type: "new-branch" as const },
  };
  expect(CreateTaskInput.safeParse(terminal).success).toBe(true);
  expect(CreateTaskInput.safeParse({ ...terminal, agent: { kind: "claude" } }).success).toBe(false);
  expect(CreateTaskInput.safeParse({ ...terminal, agent: undefined }).success).toBe(false);
});

test("a file-only create needs a chat agent and unique attachment ids", () => {
  const fileOnly = {
    projectId: "p",
    agent: { kind: "pi" as const, view: "chat" as const },
    attachmentIds: ["a", "b"],
    workspace: { type: "main-worktree" as const },
  };
  expect(CreateTaskInput.safeParse(fileOnly).success).toBe(true);
  expect(CreateTaskInput.safeParse({ ...fileOnly, attachmentIds: ["a", "a"] }).success).toBe(false);
  expect(
    CreateTaskInput.safeParse({
      ...fileOnly,
      attachmentIds: Array.from({ length: 21 }, (_, index) => `id-${index}`),
    }).success,
  ).toBe(false);
  expect(
    CreateTaskInput.safeParse({ ...fileOnly, agent: { kind: "pi", view: "terminal" } }).success,
  ).toBe(false);
  expect(CreateTaskInput.safeParse({ ...fileOnly, agent: undefined }).success).toBe(false);
});

test("a worktree directory is an optional basename on a worktree workspace", () => {
  expect(
    CreateTaskInput.safeParse(namingFrom({ type: "new-branch", directory: "oauth-work" })).success,
  ).toBe(true);
  expect(
    CreateTaskInput.safeParse(
      namingFrom({ type: "existing-branch", branch: "main", directory: "main-checkout" }),
    ).success,
  ).toBe(true);
  expect(
    CreateTaskInput.safeParse(namingFrom({ type: "new-branch", directory: "  " })).success,
  ).toBe(false);
});

test("a session requires view, label, launch and launchError on the wire", () => {
  const session = {
    id: "s1",
    taskId: "t1",
    launchCwd: "/work/t1",
    kind: "shell",
    agentSessionId: null,
    terminalId: null,
    state: "stopped",
    status: null,
    createdAt: 1,
  };
  const complete = { ...session, view: "terminal", label: null, launch: null, launchError: null };

  // The server always fills these, so a peer that leaves one out is not a shape this build reads.
  expect(Session.safeParse(session).success).toBe(false);
  expect(Session.safeParse({ ...complete, view: undefined }).success).toBe(false);
  expect(Session.safeParse({ ...complete, label: undefined }).success).toBe(false);
  expect(Session.safeParse({ ...complete, launch: undefined }).success).toBe(false);
  expect(Session.safeParse({ ...complete, launchError: undefined }).success).toBe(false);
  expect(Session.parse(complete).view).toBe("terminal");
  expect(Session.parse({ ...complete, view: "chat" }).view).toBe("chat");
  expect(Session.safeParse({ ...complete, view: "screen" }).success).toBe(false);
});
