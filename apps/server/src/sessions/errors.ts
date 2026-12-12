import type { AgentKind, SessionKind } from "@corral/protocol/rpc";
import { isAbsolute } from "node:path";

export class SessionNotFoundError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`no such session: ${id}`);
    this.id = id;
  }
}

export class AlreadyRunningError extends Error {
  constructor(id: string) {
    super(`session is already running: ${id}`);
  }
}

/** A task owns at most one main agent session alongside any number of plain shells. */
export class TaskAgentExistsError extends Error {
  readonly taskId: string;
  readonly sessionId: string;
  constructor(taskId: string, sessionId: string) {
    super(
      "this task already has a main agent session; switch providers in place or start a new task",
    );
    this.taskId = taskId;
    this.sessionId = sessionId;
  }
}

export class AgentNotFoundError extends Error {
  readonly command: string;
  constructor(command: string) {
    // A `agents.<kind>.command` is an absolute path; PATH is not where it was looked for.
    // `isAbsolute` is the same rule the config parser validates with.
    super(
      isAbsolute(command)
        ? `${command} is not an executable the server can run`
        : `${command} is not on the server's PATH`,
    );
    this.command = command;
  }
}

/** `agents.<kind>.enabled: false`: a new launch is refused; an existing session can be resumed. */
export class AgentDisabledError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind) {
    super(`the ${kind} agent is disabled in the config file`);
    this.kind = kind;
  }
}

/** `acpAgentId` names no configured `acpAgents` entry: the id is a key, never a command. */
export class AcpAgentUnknownError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`the ACP agent "${id}" is not in settings.json`);
    this.id = id;
  }
}

/** A configured `acpAgents` entry with `enabled: false`: a new launch is refused; a resume is not. */
export class AcpAgentDisabledError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`the ACP agent "${id}" is disabled in the config file`);
    this.id = id;
  }
}

/** An `acpAgentId` was named by a launch of another kind, which has no use for it. */
export class AcpAgentKindMismatchError extends Error {
  readonly kind: SessionKind;
  constructor(kind: SessionKind) {
    super(`${kind} cannot launch a configured ACP agent`);
    this.kind = kind;
  }
}

/** An instance whose `enabled` is false: refused for a new launch, usable by a restart. */
export class LaunchInstanceDisabledError extends Error {
  readonly id: string;
  readonly kind: AgentKind;
  constructor(id: string, kind: AgentKind) {
    super(`the launch profile ${id} is disabled in the config file`);
    this.id = id;
    this.kind = kind;
  }
}

/**
 * The instance's argv cannot be handed to this agent's launch. Pi accepts the non-owning switches
 * `instance-args.ts` allows; Claude, Codex and OpenCode own their argv, so a nonempty `args` is
 * refused rather than ignored. The message is written by the policy and never quotes a value.
 */
export class LaunchArgsUnsupportedError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export class LaunchProfileUnknownError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`no usable launch profile: ${id}`);
    this.id = id;
  }
}

export class LaunchProfileRevisionWithoutProfileError extends Error {
  constructor() {
    super("a profile revision needs a selected profile");
  }
}

export class LaunchProfileChangedError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`launch profile ${id} changed since it was selected`);
    this.id = id;
  }
}

export class LaunchProfileKindMismatchError extends Error {
  readonly id: string;
  readonly kind: SessionKind;
  constructor(id: string, kind: SessionKind) {
    super(`launch profile ${id} does not start a ${kind} session`);
    this.id = id;
    this.kind = kind;
  }
}

export class LaunchModelUnsupportedError extends Error {
  readonly kind: SessionKind;
  constructor(kind: SessionKind) {
    super(`${kind} has no launch-time model choice`);
    this.kind = kind;
  }
}

export class LaunchModelInvalidError extends Error {
  readonly kind: SessionKind;
  constructor(kind: SessionKind) {
    super(`the model is not a valid native model id for ${kind}`);
    this.kind = kind;
  }
}

/** A shell runs no agent, so there is nothing to put a prompt into. */
export class ShellPromptError extends Error {
  constructor() {
    super("a shell session takes no prompt");
  }
}

/**
 * A failure outside the launch contract (node-pty could not spawn, a resource limit). The
 * diagnostic is already redacted against the launch's referenced values; the message shown to
 * clients is its first line.
 */
export class LaunchSpawnError extends Error {
  readonly kind: SessionKind;
  readonly diagnostic: string;
  readonly summary: string;
  constructor(kind: SessionKind, diagnostic: string) {
    super("the session could not be launched");
    this.kind = kind;
    this.diagnostic = diagnostic;
    this.summary = diagnostic.split("\n", 1)[0] ?? "the session could not be launched";
  }
}

export class LaunchViewUnsupportedError extends Error {
  readonly kind: SessionKind;
  readonly view: "terminal" | "chat";
  constructor(kind: SessionKind, view: "terminal" | "chat") {
    super(
      kind === "shell"
        ? "a shell runs in a terminal, not in chat"
        : kind === "acp"
          ? "a local ACP agent runs as chat, not in a terminal"
          : `${kind} has no chat driver; start it in a terminal`,
    );
    this.kind = kind;
    this.view = view;
  }
}

/**
 * A terminal whose cwd is in a task's workspace did not close. Removal stops there, before the
 * worktree or the task row is touched; the message names the terminal so the remove dialog can
 * show which one held it.
 */
/**
 * An imported session's original native conversation is gone. Corral keeps the saved timeline and
 * the user's draft; it must never start a different conversation under the same task.
 */
export class NativeSessionNotFoundError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind) {
    super(`the original ${kind} conversation no longer exists`);
    this.kind = kind;
  }
}

export class TerminalCloseFailedError extends Error {
  readonly terminalId: string;
  readonly label: string | null;
  constructor(
    terminal: { id: string; label?: string | null | undefined; cwd: string },
    cause: unknown,
  ) {
    const label = terminal.label ?? null;
    const name = label === null ? terminal.id : `${label} (${terminal.id})`;
    super(
      `Could not close the terminal "${name}" in ${terminal.cwd}; the task and its worktree were not removed.`,
      { cause },
    );
    this.terminalId = terminal.id;
    this.label = label;
  }
}
