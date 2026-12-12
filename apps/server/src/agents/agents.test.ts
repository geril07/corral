import { AgentKind } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { AGENTS } from "./agents.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("each agent starts and resumes with the flags its --help documents", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  expect(AGENTS.claude.startArgs(id)).toEqual(["--session-id", id]);
  expect(AGENTS.claude.resumeArgs(id)).toEqual(["--resume", id]);
  expect(AGENTS.pi.startArgs(id)).toEqual(["--session-id", id]);
  expect(AGENTS.pi.resumeArgs(id)).toEqual(["--session-id", id]);
  expect(AGENTS.opencode.startArgs(id)).toEqual(["--session", id]);
  expect(AGENTS.opencode.resumeArgs(id)).toEqual(["--session", id]);
  expect(AGENTS.codex.startArgs(null)).toEqual([]);
  expect(AGENTS.codex.resumeArgs(id)).toEqual(["resume", id]);
  // The ACP id is the agent's, and a plain terminal has no id to name.
  expect(AGENTS.antigravity.startArgs(null)).toEqual([]);
  expect(AGENTS.antigravity.resumeArgs(id)).toEqual([]);
});

test("the ids we choose have the shape each agent accepts; Codex gets none", () => {
  expect(AGENTS.claude.newSessionId()).toMatch(UUID);
  expect(AGENTS.pi.newSessionId()).toMatch(UUID);
  expect(AGENTS.opencode.newSessionId()).toMatch(/^ses_[0-9A-Za-z]{26}$/);
  expect(AGENTS.codex.newSessionId()).toBeNull();
  // ACP assigns the id in `session/new`; the driver records it after the launch.
  expect(AGENTS.antigravity.newSessionId()).toBeNull();
  expect(AGENTS.acp.newSessionId()).toBeNull();
});

test("each agent passes the initial prompt as one argument that reads as a prompt, not as a flag or a subcommand", () => {
  const plain = "fix the failing test";
  const awkward = `-restore the "old" table\nand say why`;
  // The word the prompt starts with decides: a flag-shaped word, or the name of one of the agent's
  // own subcommands (`claude mcp`, `codex review`). `-- update` is the literal the review probed.
  const cases: [prompt: string, argv: Record<AgentKind, string[]>][] = [
    [
      plain,
      {
        claude: [` ${plain}`],
        codex: ["--", plain],
        pi: [plain],
        opencode: ["--prompt", plain],
        antigravity: [plain],
        acp: [plain],
      },
    ],
    [
      awkward,
      {
        claude: [` ${awkward}`],
        codex: ["--", awkward],
        pi: ["--", awkward],
        opencode: [`--prompt=${awkward}`],
        antigravity: ["--", awkward],
        acp: ["--", awkward],
      },
    ],
    [
      "review the diff",
      {
        claude: [" review the diff"],
        codex: ["--", "review the diff"],
        pi: ["review the diff"],
        opencode: ["--prompt", "review the diff"],
        antigravity: ["review the diff"],
        acp: ["review the diff"],
      },
    ],
    [
      "mcp",
      {
        claude: [" mcp"],
        codex: ["--", "mcp"],
        pi: ["mcp"],
        opencode: ["--prompt", "mcp"],
        antigravity: ["mcp"],
        acp: ["mcp"],
      },
    ],
    [
      " -- update",
      {
        claude: ["  -- update"],
        codex: ["--", " -- update"],
        pi: [" -- update"],
        opencode: ["--prompt", " -- update"],
        antigravity: [" -- update"],
        acp: [" -- update"],
      },
    ],
    [
      "-- update",
      {
        claude: [" -- update"],
        codex: ["--", "-- update"],
        pi: ["--", "-- update"],
        opencode: ["--prompt=-- update"],
        antigravity: ["--", "-- update"],
        acp: ["--", "-- update"],
      },
    ],
  ];

  // Codex always gets `--`, where clap reads every later word as the positional. Claude Code always
  // gets a leading space: its `--` still leaves the word as the first operand, which it dispatches.
  for (const [prompt, argv] of cases) {
    for (const kind of AgentKind.options)
      expect(AGENTS[kind].promptArgs(prompt)).toEqual(argv[kind]);
  }
});

test("a pi prompt starting with @ stays a message instead of a file to include", () => {
  const prompt = "@README.md is stale\nupdate it";
  // One leading space is what keeps pi from reading the first word as `@path`.
  expect(AGENTS.pi.promptArgs(prompt)).toEqual([` ${prompt}`]);
});

test("every agent kind has an adapter for the binary it launches", () => {
  for (const kind of AgentKind.options)
    expect(AGENTS[kind].command).toBe(kind === "antigravity" ? "agy" : kind);
});
