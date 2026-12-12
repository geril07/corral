# Keep structured chat primary and task boundaries shared

**Status:** Superseded by [0005](0005-chat-only-agent-surface.md). Recorded on 2026-12-10.

## Context

Corral supports both structured chat frontends and PTY-backed terminal agents across multiple
providers. Maintaining feature parity between structured chat and live terminal TUIs multiplies the
cost of every new capability: a running PTY cannot change its working directory in place, cannot
transparently restart with structured context handoff and offers no uniform conversation control
across CLIs.

Removing terminal agents entirely is not viable either. Some workflows—notably running the
unmodified official `claude` CLI on a corporate subscription account—require a plain PTY launch
rather than a third-party SDK integration.

## Decision

Split Corral's surface across three explicit layers:

- **Task (shared):** projects, queue/snooze/settle, checkout and worktree lifecycle, Git changes,
  pull requests, issue links and plain shell terminals. Task-level features work identically whether
  a task runs chat or terminal sessions.
- **Structured chat (primary):** conversation-level features—richer model/approval UX, context and
  plan handoff, file previews and future orchestration—target structured chat without requiring
  parity in terminal agents.
- **Terminal agents (minimal reliable mode):** launch and resume the official CLI in the task's
  workspace, report basic status and attach Corral's MCP server where the CLI supports it natively.
  Do not add split-brain state or PTY workarounds to simulate chat capabilities inside a live
  terminal.

Apply this boundary to workspaces and MCP:

- **Workspaces:** a task owns or binds at most one worktree. Moving a task started in the main
  checkout onto a worktree is a semantic task-level binding (new terminals, Git changes, pull
  requests and task file search follow the bound worktree while an already-running session keeps its
  `launchCwd` unchanged), working consistently across both chat and terminal modes.
- **MCP:** keep `/mcp` and per-launch scoped credentials as a general Corral ↔ agent bridge for
  task-level operations (such as binding or creating a task's worktree and managing task metadata)
  without assuming live-PTY control.

## Consequences

New agent-facing features default to the task layer or structured chat. Contributors and agents
should not expand `terminal ↔ chat` parity when adding capabilities. The dual-view mechanics this
decision left in place were removed by issue #410: `Session.view` is now fixed at creation.

The exact MCP tool shape for worktree creation/attachment and task-level checkout UI are designed
separately on top of these boundaries.
