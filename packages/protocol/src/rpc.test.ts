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

test("a session's view may be omitted, reads back as terminal, and is only terminal or chat", () => {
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

  // A protocol 9 server from before B1's migration has no view column; the default supplies
  // `terminal`, so every read carries the field and there is one definition of "absent means
  // terminal". The server's own rows always name it.
  expect(Session.parse(session).view).toBe("terminal");
  expect(Session.parse({ ...session, view: "terminal" }).view).toBe("terminal");
  expect(Session.parse({ ...session, view: "chat" }).view).toBe("chat");
  expect(Session.safeParse({ ...session, view: "screen" }).success).toBe(false);
});
