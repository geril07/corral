import type { AgentKind } from "@corral/protocol/rpc";

export class ImportUnsupportedError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export class ImportCandidateStaleError extends Error {}

export class ImportSourceReadError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export class ImportSessionUnresumableError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export class ImportHistoryUnreadableError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export class ImportSourceBusyError extends Error {
  readonly kind: AgentKind;
  constructor(kind: AgentKind) {
    super(`the ${kind} conversation is already being written`);
    this.kind = kind;
  }
}

export class ImportWorktreeInUseError extends Error {
  readonly taskId: string;
  readonly taskTitle: string;
  constructor(taskId: string, taskTitle: string) {
    super("another task already uses that worktree");
    this.taskId = taskId;
    this.taskTitle = taskTitle;
  }
}

export class ImportSourceChangedError extends Error {}
