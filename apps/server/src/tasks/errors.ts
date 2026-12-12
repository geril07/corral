export class TaskNotFoundError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`no such task: ${id}`);
    this.id = id;
  }
}

/** A title with nothing in it. The wire schema refuses it before the handler; a direct caller gets the same refusal. */
export class BlankTaskTitleError extends Error {
  constructor() {
    super("a task needs a title");
  }
}

/** A wake time that is not an epoch millisecond time in the future. */
export class SnoozeTimeError extends Error {
  constructor(until: number) {
    super(`${until} is not a future wake time`);
  }
}

/** What still refuses a snooze: a permission or sign-in request, but not a question. */
export type SnoozeBlocker = "permission" | "auth";

/** A task whose agent waits on a permission or sign-in cannot be hidden. */
export class TaskNeedsUserError extends Error {
  readonly blocker: SnoozeBlocker;

  constructor(blocker: SnoozeBlocker) {
    super(
      blocker === "auth"
        ? "this task's agent is waiting to sign in, so it cannot be snoozed"
        : "this task's agent is waiting on a permission, so it cannot be snoozed",
    );
    this.blocker = blocker;
  }
}

/** A settled task is already off the list, and two hidden states would need a rule for which shows. */
export class SettledTaskSnoozeError extends Error {
  constructor() {
    super("a settled task is already off the active list; make it active to snooze it");
  }
}

export class WorktreeDirtyError extends Error {
  readonly files: string[];
  constructor(files: string[]) {
    super(`worktree has local changes, including ignored files: ${files.join(", ")}`);
    this.files = files;
  }
}
/** A task create named attachments for a launch that cannot receive them. */
export class TaskAttachmentsUnsupportedError extends Error {
  constructor() {
    super("Files can be attached to a structured chat task only.");
  }
}
export class WorkspaceChangedError extends Error {
  constructor() {
    super("The task workspace changed. Review it before retrying.");
  }
}
