# Make chat the only agent surface

**Status:** Accepted. Recorded on 2026-12-12. Supersedes the terminal-agent layer of
[0004](0004-chat-primary-and-task-boundaries.md).

## Context

0004 kept three layers: a shared task layer, structured chat as primary, and terminal agents as a
minimal PTY mode. The minimal mode still owned a lifecycle of its own: a TUI launched in a PTY, an
agent id discovered from a rollout, status reported over OSC 7501 or an HTTP plugin, a
terminal-backed chat overlay reading the TUI's conversation, a terminal branch of session import and
scoped MCP tools for the CLI. That second agent surface kept "chat", "terminal" and "chat view"
ambiguous, and every capability paid for both.

## Decision

- A task always starts as chat through its driver. `Session.view`, `tasks.view`,
  `projects.<path>.view`, `sessions.start.view`, terminal agent launches and their status channels
  are removed.
- A terminal is a plain shell the user opens by hand. It carries no agent identity and is never
  opened by a task, an import or a restart on its own.
- An agent without a chat driver is not a Corral agent. Naming one in a task is a config problem, and
  the create is refused with `AGENT_CHAT_UNSUPPORTED` instead of opening a terminal. Codex remains a
  known CLI for unattended naming only.
- No compatibility layer. The migration deletes stored terminal-agent sessions; their tasks keep
  their title, prompt and worktree and open without a session. A config that still carries a `view`
  key is reported as a problem.
- Chat view over a terminal is out of scope. Its previous implementation depended on the removed
  terminal-agent substrate; attaching a conversation to a plain terminal is a separate feature.

## Consequences

- Running the official CLI on a corporate subscription survives only as a manual terminal command,
  without Corral's session, resume, status, import or scoped tools.
- Import is chat-only: a native codex rollout can no longer become a task.
- Agent status comes only from chat drivers; a TUI in a terminal never reports working or done,
  because Corral does not know what runs there.
- The shared task layer is unchanged: checkout lifecycle, Git changes, pull requests and issues work
  the same for every task.
