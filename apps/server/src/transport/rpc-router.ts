import type { AuthScope } from "@corral/protocol/auth";
import { PROTOCOL_VERSION } from "@corral/protocol/handshake";
import {
  contract,
  type PairedDeviceInfo,
  type RpcProcedurePath,
  type ServerAccessInfo,
} from "@corral/protocol/rpc";
import { implement } from "@orpc/server";
import type { AdmissionService } from "../auth/admission.ts";
import type { PairedDeviceRecord, PairedDeviceStore } from "../auth/paired-devices.ts";
import type { PairingCodeStore } from "../auth/pairing-codes.ts";
import {
  CliPublicDomainError,
  DuplicatePublicDomainError,
  InvalidPublicDomainError,
  normalizePublicDomain,
  PublicDomainLimitError,
  PublicDomainNotFoundError,
  type PublicDomainStore,
} from "../auth/public-domains.ts";
import type { ChatService } from "../chat/chat-service.ts";
import { DelegationError, type DelegationManager } from "../chat/delegation-manager.ts";
import {
  ChatAttachmentUnknownError,
  ChatChoiceChangedError,
  ChatMessageEmptyError,
  ChatModelUnsupportedError,
  ChatModelLevelError,
  ChatNativeSessionNotFoundError,
  ChatReasoningUnsupportedError,
  ChatRequestUnknownError,
  ChatBranchError,
  ChatStaleEpochError,
  ChatTurnActiveError,
  ChatUnavailableError,
  ChatVariantUnsupportedError,
} from "../chat/chat-errors.ts";
import type { ChangesService } from "../changes/changes-service.ts";
import {
  ChangesBranchMismatchError,
  ChangesEmptyMessageError,
  ChangesNoRemoteError,
  ChangesNothingStagedError,
  ChangesPushRequiredError,
  ChangesRemoteMismatchError,
  ChangeFileUnknownError,
  PullRequestAuthRequiredError,
  PullRequestCliMissingError,
  PullRequestFailedError,
  PullRequestInvalidResponseError,
} from "../changes/errors.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import {
  ConfigChangedError,
  ConfigInvalidError,
  ConfigValidationError,
} from "../config/config-update.ts";
import { workspaceMissingMessage } from "@corral/protocol/workspace";
import { workspaceExists } from "../files/file-access.ts";
import {
  EditorNotFoundError,
  EditorUnsetError,
  FileChangedError,
  FileIsDirectoryError,
  FileNotFoundError,
  FileOutsideWorkspaceError,
  FileTooLargeError,
  FileTypeUnsupportedError,
  FileUnreadableError,
  WorkspaceMissingError,
} from "../files/errors.ts";
import type { FilesService } from "../files/files-service.ts";
import type { ImportService } from "../imports/import-service.ts";
import {
  ImportCandidateStaleError,
  ImportHistoryUnreadableError,
  ImportSessionUnresumableError,
  ImportSourceBusyError,
  ImportSourceReadError,
  ImportUnsupportedError,
  ImportWorktreeInUseError,
} from "../imports/errors.ts";
import { InvalidGitRefError } from "../git/diff.ts";
import { GitError } from "../git/git.ts";
import {
  InvalidIssueUrlError,
  IssueAuthRequiredError,
  IssueCliMissingError,
  IssueFetchFailedError,
  IssueFetchTimeoutError,
  IssueHostUntrustedError,
  IssueProviderRequiredError,
  IssueResponseInvalidError,
  IssueUnsupportedPortError,
} from "../issues/errors.ts";
import {
  HasLiveTerminalsError,
  NotAGitRepositoryError,
  ProjectExistsError,
  ProjectNotFoundError,
} from "../projects/errors.ts";
import type { ProjectService } from "../projects/project-service.ts";
import {
  AcpAgentDisabledError,
  AcpAgentKindMismatchError,
  AcpAgentUnknownError,
  AgentDisabledError,
  AgentNotFoundError,
  AlreadyRunningError,
  LaunchArgsUnsupportedError,
  LaunchInstanceDisabledError,
  LaunchModelInvalidError,
  LaunchModelUnsupportedError,
  LaunchProfileChangedError,
  LaunchProfileKindMismatchError,
  LaunchProfileRevisionWithoutProfileError,
  LaunchProfileUnknownError,
  LaunchSpawnError,
  AgentChatUnsupportedError,
  NativeSessionNotFoundError,
  SessionNotFoundError,
  TaskAgentExistsError,
  TerminalCloseFailedError,
} from "../sessions/errors.ts";
import {
  MissingEnvRefError,
  MissingSecretRefError,
  ReservedEnvRefError,
} from "../agents/launch-env.ts";
import { SecretInvalidError, type SecretStore } from "../secrets/secret-store.ts";
import type { SessionKind } from "@corral/protocol/rpc";
import type { AgentKind } from "@corral/protocol/config";
import type { IssueProvider } from "@corral/protocol/rpc";
import type { SessionService } from "../sessions/session-service.ts";
import {
  BlankTaskTitleError,
  SettledTaskSnoozeError,
  SnoozeTimeError,
  TaskAttachmentsUnsupportedError,
  TaskNeedsUserError,
  TaskNotFoundError,
  WorkspaceChangedError,
  WorktreeDirtyError,
} from "../tasks/errors.ts";
import type { TaskService } from "../tasks/task-service.ts";
import type { TerminalRegistry } from "../terminals/terminal-registry.ts";

import {
  ModelPreferencesChangedError,
  ModelPreferencesConfigError,
  type ModelPreferencesStore,
} from "../models/model-preferences.ts";
import type { CommandCatalogService } from "../models/command-catalog.ts";
import type { ModelCatalogService } from "../models/model-catalog.ts";

export interface RpcServices {
  admission: AdmissionService;
  serverId: string;
  features: readonly string[];
  devices: PairedDeviceStore;
  pairingCodes: PairingCodeStore;
  /** The link a pairing code opens, or `null` when no reachable origin exists. */
  pairingUrlFor: (code: string) => string | null;
  /** Saved HTTPS domains; the CLI's `--public-url` is passed separately and never stored here. */
  publicDomains: PublicDomainStore;
  cliPublicUrl: URL | undefined;
  /** The server's live listener and reachable origins, read per call. */
  serverAccess: () => ServerAccessInfo;
  modelPreferences: ModelPreferencesStore;
  modelCatalog: ModelCatalogService;
  commandCatalog: CommandCatalogService;
  config: ConfigWatcher;
  secrets: SecretStore;
  projects: ProjectService;
  tasks: TaskService;
  sessions: SessionService;
  imports: ImportService;
  chat: ChatService;
  delegation?: DelegationManager;
  changes: ChangesService;
  terminals: TerminalRegistry;
  files: FilesService;
}

/**
 * The scope each procedure needs. `satisfies Record<RpcProcedurePath, AuthScope>` makes a missing
 * or misspelled path a compile error; the middleware still fails closed on an unmapped path so a
 * runtime contract mismatch cannot become an allow.
 */
const RPC_REQUIRED_SCOPES = {
  "models.watch": "read",
  "models.save": "write",
  "models.targetOrder": "read",
  "models.saveTargetOrder": "write",
  "models.catalog": "read",
  "models.thinking": "read",
  "models.memory": "read",
  "models.select": "write",
  "config.watch": "read",
  "config.update": "write",
  "secrets.list": "read",
  "secrets.set": "write",
  "secrets.delete": "write",
  "server.info": "read",
  "projects.directories": "read",
  "projects.add": "write",
  "projects.remove": "write",
  "projects.setPinned": "write",
  "projects.branches": "read",
  "projects.baseRefs": "read",
  "projects.resolveIssue": "read",
  "projects.watch": "read",
  "tasks.create": "write",
  "tasks.importSession": "write",
  "tasks.setState": "write",
  "tasks.snooze": "write",
  "tasks.unsnooze": "write",
  "tasks.rename": "write",
  "tasks.remove": "write",
  "tasks.markSeen": "write",
  "tasks.watch": "read",
  "sessions.start": "write",
  "sessions.importCandidates": "write",
  "sessions.restart": "write",
  "sessions.stop": "write",
  "sessions.remove": "write",
  "sessions.setLabel": "write",
  "sessions.watch": "read",
  "chat.capabilities": "read",
  "chat.commandsCatalog": "read",
  "chat.history": "read",
  "chat.subagents": "read",
  "chat.watch": "read",
  "chat.send": "write",
  "chat.abort": "write",
  "chat.respond": "write",
  "chat.declinePermissions": "write",
  "chat.setModel": "write",
  "chat.setReasoning": "write",
  "chat.cancelQueued": "write",
  "chat.editQueued": "write",
  "chat.sendQueuedNow": "write",
  "chat.retryQueuedSwitch": "write",
  "chat.stageSwitch": "write",
  "chat.reload": "write",
  "chat.switchProvider": "write",
  "chat.retrySwitch": "write",
  "chat.retryFirstTurn": "write",
  "chat.search": "read",
  "chat.fork": "write",
  "chat.rewind": "write",
  "changes.watch": "read",
  "changes.files": "read",
  "changes.diff": "read",
  "changes.refs": "read",
  "changes.finish": "read",
  "changes.stage": "write",
  "changes.commit": "write",
  "changes.push": "write",
  "changes.createPullRequest": "write",
  "changes.pullRequest": "read",
  "files.resolve": "read",
  "files.search": "read",
  "files.read": "read",
  "files.readText": "read",
  "files.list": "read",
  "files.openEditor": "write",
  "terminals.list": "read",
  "terminals.create": "terminal:write",
  "terminals.close": "terminal:write",
  "terminals.setLabel": "write",
  "terminals.watch": "read",
  "devices.list": "read",
  "devices.createPairingCode": "write",
  "devices.revoke": "write",
  "devices.rename": "write",
  "devices.access": "read",
  "devices.addDomain": "write",
  "devices.removeDomain": "write",
} satisfies Record<RpcProcedurePath, AuthScope>;

/** Runs `run`; a domain error becomes the typed RPC error `translate` returns for it, anything else propagates. */
async function translating<T>(
  run: () => T | Promise<T>,
  translate: (error: unknown) => Error | undefined,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw translate(error) ?? error;
  }
}

function pairedDeviceInfo(device: PairedDeviceRecord, currentId: string): PairedDeviceInfo {
  return {
    id: device.id,
    name: device.name,
    createdAt: device.createdAt,
    lastUsedAt: device.lastUsedAt,
    current: device.id === currentId,
  };
}

/**
 * Maps the Changes tab's write refusals onto the contract's codes: the confirmation's remote or
 * branch no longer matches, nothing staged, an empty message, the branch not pushed yet, and the
 * native CLI's own failures. `undefined` lets anything else propagate.
 */
function changesWriteError(
  error: unknown,
  errors: {
    TASK_NOT_FOUND: (options: { data: { id: string } }) => Error;
    GIT_FAILED: (options: { data: { message: string } }) => Error;
    WORKSPACE_CHANGED: () => Error;
    CHANGES_REMOTE_MISMATCH: (options: {
      data: { remote: string; confirmed: string; actual: string };
    }) => Error;
    CHANGES_NO_REMOTE: (options: { data: { branch: string } }) => Error;
    CHANGES_BRANCH_MISMATCH: (options: {
      data: { confirmed: string; actual: string | null };
    }) => Error;
    CHANGES_NOTHING_STAGED: (options?: Record<string, never>) => Error;
    CHANGES_EMPTY_MESSAGE: (options?: Record<string, never>) => Error;
    CHANGES_PUSH_REQUIRED: (options: { data: { remote: string; branch: string } }) => Error;
    CHANGES_CLI_MISSING: (options: { data: { command: string } }) => Error;
    CHANGES_AUTH_REQUIRED: (options: { data: { provider: IssueProvider } }) => Error;
    CHANGES_CLI_FAILED: (options: { data: { provider: IssueProvider; message: string } }) => Error;
    CHANGES_RESPONSE_INVALID: (options: { data: { provider: IssueProvider } }) => Error;
  },
): Error | undefined {
  if (error instanceof TaskNotFoundError) return errors.TASK_NOT_FOUND({ data: { id: error.id } });
  if (error instanceof WorkspaceChangedError) return errors.WORKSPACE_CHANGED();
  if (error instanceof GitError) return errors.GIT_FAILED({ data: { message: error.message } });
  if (error instanceof ChangesRemoteMismatchError) {
    return errors.CHANGES_REMOTE_MISMATCH({
      data: { remote: error.remote, confirmed: error.confirmed, actual: error.actual },
    });
  }
  if (error instanceof ChangesNoRemoteError)
    return errors.CHANGES_NO_REMOTE({ data: { branch: error.branch } });
  if (error instanceof ChangesBranchMismatchError) {
    return errors.CHANGES_BRANCH_MISMATCH({
      data: { confirmed: error.confirmed, actual: error.actual },
    });
  }
  if (error instanceof ChangesNothingStagedError) return errors.CHANGES_NOTHING_STAGED();
  if (error instanceof ChangesEmptyMessageError) return errors.CHANGES_EMPTY_MESSAGE();
  if (error instanceof ChangesPushRequiredError) {
    return errors.CHANGES_PUSH_REQUIRED({ data: { remote: error.remote, branch: error.branch } });
  }
  if (error instanceof PullRequestCliMissingError)
    return errors.CHANGES_CLI_MISSING({ data: { command: error.command } });
  if (error instanceof PullRequestAuthRequiredError)
    return errors.CHANGES_AUTH_REQUIRED({ data: { provider: error.provider } });
  if (error instanceof PullRequestFailedError)
    return errors.CHANGES_CLI_FAILED({
      data: { provider: error.provider, message: error.message },
    });
  if (error instanceof PullRequestInvalidResponseError)
    return errors.CHANGES_RESPONSE_INVALID({ data: { provider: error.provider } });
  return undefined;
}

/** Maps the launch errors shared by start and restart; `undefined` lets anything else propagate. */
function launchError(
  error: unknown,
  errors: {
    LAUNCH_PROFILE_UNKNOWN: (options: { data: { id: string } }) => Error;
    LAUNCH_PROFILE_CHANGED: (options: { data: { id: string } }) => Error;
    LAUNCH_PROFILE_REVISION_UNSUPPORTED: (options?: Record<string, never>) => Error;
    LAUNCH_PROFILE_KIND_MISMATCH: (options: { data: { id: string; kind: SessionKind } }) => Error;
    LAUNCH_MODEL_UNSUPPORTED: (options: { data: { kind: SessionKind } }) => Error;
    LAUNCH_MODEL_INVALID: (options: { data: { kind: SessionKind } }) => Error;
    LAUNCH_ENV_MISSING: (options: { data: { profileId: string | null; name: string } }) => Error;
    LAUNCH_ENV_RESERVED: (options: { data: { name: string } }) => Error;
    LAUNCH_SECRET_MISSING: (options: {
      data: { profileId: string | null; secretRef: string };
    }) => Error;
    AGENT_CHAT_UNSUPPORTED: (options: { data: { kind: AgentKind } }) => Error;
    AGENT_DISABLED: (options: { data: { kind: AgentKind } }) => Error;
    LAUNCH_FAILED: (options: { data: { kind: SessionKind; message: string } }) => Error;
    NATIVE_SESSION_NOT_FOUND?: (options: { data: { kind: AgentKind } }) => Error;
  },
): Error | undefined {
  if (
    error instanceof NativeSessionNotFoundError ||
    error instanceof ChatNativeSessionNotFoundError
  )
    return errors.NATIVE_SESSION_NOT_FOUND?.({ data: { kind: error.kind } });
  if (error instanceof LaunchProfileUnknownError)
    return errors.LAUNCH_PROFILE_UNKNOWN({ data: { id: error.id } });
  if (error instanceof LaunchProfileChangedError)
    return errors.LAUNCH_PROFILE_CHANGED({ data: { id: error.id } });
  if (error instanceof LaunchProfileRevisionWithoutProfileError)
    return errors.LAUNCH_PROFILE_REVISION_UNSUPPORTED();
  if (error instanceof LaunchProfileKindMismatchError)
    return errors.LAUNCH_PROFILE_KIND_MISMATCH({ data: { id: error.id, kind: error.kind } });
  if (error instanceof LaunchModelUnsupportedError)
    return errors.LAUNCH_MODEL_UNSUPPORTED({ data: { kind: error.kind } });
  if (error instanceof LaunchModelInvalidError)
    return errors.LAUNCH_MODEL_INVALID({ data: { kind: error.kind } });
  if (error instanceof MissingEnvRefError)
    return errors.LAUNCH_ENV_MISSING({
      data: { profileId: error.profileId, name: error.variable },
    });
  if (error instanceof MissingSecretRefError)
    return errors.LAUNCH_SECRET_MISSING({
      data: { profileId: error.profileId, secretRef: error.secretRef },
    });
  if (error instanceof ReservedEnvRefError)
    return errors.LAUNCH_ENV_RESERVED({ data: { name: error.variable } });
  if (error instanceof AgentChatUnsupportedError)
    return errors.AGENT_CHAT_UNSUPPORTED({ data: { kind: error.kind } });
  if (error instanceof AgentDisabledError)
    return errors.AGENT_DISABLED({ data: { kind: error.kind } });
  // A named ACP entry that is missing or disabled has no wire code of its own: it is a launch
  // refusal with a safe sentence, like a disabled instance.
  if (error instanceof AcpAgentUnknownError || error instanceof AcpAgentDisabledError)
    return errors.LAUNCH_FAILED({ data: { kind: "acp", message: error.message } });
  if (error instanceof AcpAgentKindMismatchError)
    return errors.LAUNCH_FAILED({ data: { kind: error.kind, message: error.message } });
  // Disabled instances and unsupported instance argv have no wire code of their own: both are
  // refusals of a launch with a safe sentence, so they use the launch failure's message.
  if (error instanceof LaunchInstanceDisabledError || error instanceof LaunchArgsUnsupportedError)
    return errors.LAUNCH_FAILED({ data: { kind: error.kind, message: error.message } });
  // A workspace deleted outside Corral answers through the existing launch refusal, with the
  // named sentence as its message; no wire code of its own.
  if (error instanceof WorkspaceMissingError)
    return errors.LAUNCH_FAILED({ data: { kind: error.kind, message: error.message } });
  if (error instanceof LaunchSpawnError)
    return errors.LAUNCH_FAILED({ data: { kind: error.kind, message: error.summary } });
  return undefined;
}

function importError(
  error: unknown,
  errors: {
    IMPORT_UNSUPPORTED: (options: { data: { kind: AgentKind; message: string } }) => Error;
    IMPORT_CANDIDATE_STALE: (options: { data: { message: string } }) => Error;
    IMPORT_SOURCE_READ_FAILED: (options: { data: { kind: AgentKind; message: string } }) => Error;
    NATIVE_SESSION_NOT_FOUND: (options: { data: { kind: AgentKind } }) => Error;
    IMPORT_SESSION_UNRESUMABLE: (options: { data: { kind: AgentKind; message: string } }) => Error;
    IMPORT_HISTORY_UNREADABLE: (options: { data: { kind: AgentKind; message: string } }) => Error;
    IMPORT_SOURCE_BUSY: (options: { data: { kind: AgentKind } }) => Error;
    IMPORT_WORKTREE_IN_USE: (options: { data: { taskId: string; taskTitle: string } }) => Error;
  },
): Error | undefined {
  if (error instanceof ImportUnsupportedError)
    return errors.IMPORT_UNSUPPORTED({ data: { kind: error.kind, message: error.message } });
  if (error instanceof ImportCandidateStaleError)
    return errors.IMPORT_CANDIDATE_STALE({ data: { message: error.message } });
  if (error instanceof ImportSourceReadError)
    return errors.IMPORT_SOURCE_READ_FAILED({ data: { kind: error.kind, message: error.message } });
  if (error instanceof NativeSessionNotFoundError)
    return errors.NATIVE_SESSION_NOT_FOUND({ data: { kind: error.kind } });
  if (error instanceof ImportSessionUnresumableError)
    return errors.IMPORT_SESSION_UNRESUMABLE({
      data: { kind: error.kind, message: error.message },
    });
  if (error instanceof ImportHistoryUnreadableError)
    return errors.IMPORT_HISTORY_UNREADABLE({
      data: { kind: error.kind, message: error.message },
    });
  if (error instanceof ImportSourceBusyError)
    return errors.IMPORT_SOURCE_BUSY({ data: { kind: error.kind } });
  if (error instanceof ImportWorktreeInUseError)
    return errors.IMPORT_WORKTREE_IN_USE({
      data: { taskId: error.taskId, taskTitle: error.taskTitle },
    });
  return undefined;
}

/**
 * Maps the chat driver's refusals to the typed errors of the `chat.*` contract. Each procedure
 * declares only its own codes, so a constructor that the caller's contract lacks stays undefined
 * and the error propagates instead (a driver bug, not a wire answer).
 */
function chatError(
  error: unknown,
  errors: {
    CHAT_UNAVAILABLE?: (options: {
      data: {
        message: string;
        reason: "no-driver" | "not-started" | "exited" | "turn-unconfirmed";
      };
    }) => Error;
    CHAT_REQUEST_UNKNOWN?: (options: { data: { requestId: string } }) => Error;
    CHAT_MODEL_UNSUPPORTED?: (options: {
      data: { model: { provider: string | null; id: string } };
    }) => Error;
    CHAT_REASONING_UNSUPPORTED?: (options: { data: { level: string } }) => Error;
    CHAT_VARIANT_UNSUPPORTED?: (options: { data: { variant: string } }) => Error;
    CHAT_MODEL_LEVEL_PARTIAL?: (options: {
      data: { model: { provider: string | null; id: string }; level: string };
    }) => Error;
    CHAT_CHOICE_CHANGED?: () => Error;
    TURN_ACTIVE?: (options: { data: { message: string } }) => Error;
    CHAT_INVALID_BOUNDARY?: (options: { data: { message: string } }) => Error;
    CHAT_REWIND_QUEUE_PENDING?: (options: { data: { message: string } }) => Error;
    CHAT_REWIND_DELIVERY_BLOCKED?: (options: { data: { message: string } }) => Error;
    STALE_EPOCH?: (options: { data: { message: string } }) => Error;
    CHAT_ATTACHMENT_UNKNOWN?: (options: { data: { id: string } }) => Error;
    CHAT_MESSAGE_EMPTY?: () => Error;
    NATIVE_SESSION_NOT_FOUND?: (options: { data: { kind: AgentKind } }) => Error;
    IMPORT_SOURCE_READ_FAILED?: (options: { data: { kind: AgentKind; message: string } }) => Error;
  },
): Error | undefined {
  if (error instanceof ImportSourceReadError)
    return errors.IMPORT_SOURCE_READ_FAILED?.({
      data: { kind: error.kind, message: error.message },
    });
  if (
    error instanceof NativeSessionNotFoundError ||
    error instanceof ChatNativeSessionNotFoundError
  )
    return errors.NATIVE_SESSION_NOT_FOUND?.({ data: { kind: error.kind } });
  if (error instanceof ChatUnavailableError)
    return errors.CHAT_UNAVAILABLE?.({ data: { message: error.message, reason: error.reason } });
  if (error instanceof DelegationError)
    return errors.CHAT_UNAVAILABLE?.({ data: { message: error.message, reason: "exited" } });
  if (error instanceof ChatTurnActiveError)
    return errors.TURN_ACTIVE?.({ data: { message: error.message } });
  if (error instanceof ChatBranchError)
    return errors[error.code]?.({ data: { message: error.message } });
  if (error instanceof ChatStaleEpochError)
    return errors.STALE_EPOCH?.({ data: { message: error.message } });
  if (error instanceof ChatAttachmentUnknownError)
    return errors.CHAT_ATTACHMENT_UNKNOWN?.({ data: { id: error.attachmentId } });
  if (error instanceof ChatMessageEmptyError) return errors.CHAT_MESSAGE_EMPTY?.();
  if (error instanceof ChatRequestUnknownError)
    return errors.CHAT_REQUEST_UNKNOWN?.({ data: { requestId: error.requestId } });
  if (error instanceof ChatModelUnsupportedError)
    return errors.CHAT_MODEL_UNSUPPORTED?.({ data: { model: error.model } });
  if (error instanceof ChatReasoningUnsupportedError)
    return errors.CHAT_REASONING_UNSUPPORTED?.({ data: { level: error.level } });
  if (error instanceof ChatVariantUnsupportedError)
    return errors.CHAT_VARIANT_UNSUPPORTED?.({ data: { variant: error.variant } });
  if (error instanceof ChatChoiceChangedError) return errors.CHAT_CHOICE_CHANGED?.();
  if (error instanceof ChatModelLevelError)
    return errors.CHAT_MODEL_LEVEL_PARTIAL?.({ data: { model: error.model, level: error.level } });
  return undefined;
}

/**
 * Maps the path refusals of `files.*` (`packages/protocol/src/rpc.ts`, `fileErrors`). Each procedure
 * declares only its own codes, so a constructor the caller's contract lacks stays undefined and the
 * error propagates as a server bug rather than as a wire answer.
 */
interface FileHandlerErrors {
  readonly TASK_NOT_FOUND?: (options: { data: { id: string } }) => Error;
  readonly SESSION_NOT_FOUND: (options: { data: { id: string } }) => Error;
  readonly PROJECT_NOT_FOUND?: (options: { data: { id: string } }) => Error;
  readonly WORKSPACE_CHANGED: () => Error;
  readonly FILE_OUTSIDE_WORKSPACE?: (options: { data: { path: string } }) => Error;
  readonly FILE_NOT_FOUND?: (options: { data: { path: string } }) => Error;
  readonly FILE_IS_DIRECTORY?: (options: { data: { path: string } }) => Error;
  readonly FILE_TOO_LARGE?: (options: {
    data: { path: string; size: number; limit: number };
  }) => Error;
  readonly FILE_TYPE_UNSUPPORTED?: (options: { data: { path: string } }) => Error;
  readonly FILE_UNREADABLE?: (options: { data: { path: string } }) => Error;
  readonly FILE_CHANGED?: (options: { data: { path: string } }) => Error;
  readonly EDITOR_UNSET?: (options: { data: { reason: string } }) => Error;
  readonly EDITOR_NOT_FOUND?: (options: { data: { command: string } }) => Error;
}

function localFileError(error: unknown, errors: FileHandlerErrors): Error | undefined {
  if (error instanceof TaskNotFoundError)
    return errors.TASK_NOT_FOUND?.({ data: { id: error.id } });
  if (error instanceof SessionNotFoundError)
    return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
  if (error instanceof ProjectNotFoundError)
    return errors.PROJECT_NOT_FOUND?.({ data: { id: error.id } });
  if (error instanceof WorkspaceChangedError) return errors.WORKSPACE_CHANGED();
  if (error instanceof FileOutsideWorkspaceError)
    return errors.FILE_OUTSIDE_WORKSPACE?.({ data: { path: error.path } });
  if (error instanceof FileNotFoundError)
    return errors.FILE_NOT_FOUND?.({ data: { path: error.path } });
  if (error instanceof FileIsDirectoryError)
    return errors.FILE_IS_DIRECTORY?.({ data: { path: error.path } });
  if (error instanceof FileTooLargeError)
    return errors.FILE_TOO_LARGE?.({
      data: { path: error.path, size: error.size, limit: error.limit },
    });
  if (error instanceof FileTypeUnsupportedError)
    return errors.FILE_TYPE_UNSUPPORTED?.({ data: { path: error.path } });
  if (error instanceof FileUnreadableError)
    return errors.FILE_UNREADABLE?.({ data: { path: error.path } });
  if (error instanceof FileChangedError)
    return errors.FILE_CHANGED?.({ data: { path: error.path } });
  if (error instanceof EditorUnsetError)
    return errors.EDITOR_UNSET?.({ data: { reason: error.reason } });
  if (error instanceof EditorNotFoundError)
    return errors.EDITOR_NOT_FOUND?.({ data: { command: error.command } });
  return undefined;
}

export function createRpcRouter({
  admission,
  serverId,
  features,
  devices,
  pairingCodes,
  pairingUrlFor,
  publicDomains,
  cliPublicUrl,
  serverAccess,
  modelPreferences,
  modelCatalog,
  commandCatalog,
  config,
  secrets,
  projects,
  tasks,
  sessions,
  imports,
  chat,
  delegation,
  changes,
  terminals,
  files,
}: RpcServices) {
  const os = implement(contract)
    .$context<{ principalId: string }>()
    .use(async ({ context, path, next, errors }) => {
      const required = (RPC_REQUIRED_SCOPES as Record<string, AuthScope | undefined>)[
        path.join(".")
      ];
      if (required === undefined) throw errors.FORBIDDEN();
      const principal = admission.resolvePrincipal(context.principalId);
      if (principal === null) throw errors.UNAUTHORIZED();
      if (!admission.hasScope(principal, required)) throw errors.FORBIDDEN();
      return next({ context: { ...context, principal } });
    });
  // An answer or a terminal-composer message is the user coming back to the task, so it ends a
  // snooze. Agent activity does not call this: a snoozed task keeps working in the background.
  const wakeTaskForSession = async (sessionId: string): Promise<void> => {
    const taskId = sessions.taskId(sessionId);
    if (taskId !== undefined) await tasks.unsnooze(taskId);
  };
  return os.router({
    server: {
      info: os.server.info.handler(({ context }) => ({
        serverId,
        protocolVersion: PROTOCOL_VERSION,
        features: [...features],
        principal: {
          id: context.principal.id,
          kind: context.principal.kind,
          scopes: [...context.principal.scopes],
        },
      })),
    },
    devices: {
      list: os.devices.list.handler(({ context }) => ({
        devices: devices
          .listActive()
          .map((device) => pairedDeviceInfo(device, context.principal.id)),
      })),
      createPairingCode: os.devices.createPairingCode.handler(() => {
        const { code, expiresAt } = pairingCodes.create();
        return { code, url: pairingUrlFor(code), expiresAt };
      }),
      revoke: os.devices.revoke.handler(({ input }) => {
        // `local-bootstrap` has no row, so the lookup refuses it before revocation is considered.
        if (devices.findActiveById(input.id) === null) return { revoked: false };
        admission.revokePrincipal(input.id);
        return { revoked: true };
      }),
      rename: os.devices.rename.handler(({ input, context, errors }) => {
        const renamed = devices.rename(input.id, input.name);
        if (renamed === null)
          throw errors.NOT_FOUND({
            data: { id: input.id, message: "This device no longer exists." },
          });
        return { device: pairedDeviceInfo(renamed, context.principal.id) };
      }),
      access: os.devices.access.handler(() => serverAccess()),
      // `addDomain`/`removeDomain` rely on Tier 2's `OWNER_SCOPES` trust boundary: publishing a
      // reachable origin is the same owner authority as shell and terminal access. Revisit this if
      // restricted device roles (scopes narrower than owner) are ever introduced.
      addDomain: os.devices.addDomain.handler(({ input, errors }) =>
        translating(
          () => {
            publicDomains.add(input.domain, cliPublicUrl);
            return serverAccess();
          },
          (error) => {
            if (error instanceof InvalidPublicDomainError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            if (error instanceof DuplicatePublicDomainError)
              return errors.CONFLICT({ data: { message: error.message } });
            if (error instanceof PublicDomainLimitError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      removeDomain: os.devices.removeDomain.handler(({ input, errors }) =>
        translating(
          () => {
            const origin = normalizePublicDomain(input.origin).origin;
            if (publicDomains.remove(origin)) return serverAccess();
            if (cliPublicUrl !== undefined && origin === cliPublicUrl.origin) {
              throw new CliPublicDomainError(origin);
            }
            throw new PublicDomainNotFoundError(origin);
          },
          (error) => {
            if (error instanceof InvalidPublicDomainError || error instanceof CliPublicDomainError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            if (error instanceof PublicDomainNotFoundError)
              return errors.NOT_FOUND({
                data: { origin: error.origin, message: "This domain is not configured." },
              });
            return undefined;
          },
        ),
      ),
    },
    models: {
      watch: os.models.watch.handler(({ signal }) => modelPreferences.watch(signal)),
      save: os.models.save.handler(({ input, errors }) =>
        translating(
          () => modelPreferences.save(input),
          (error) =>
            error instanceof ModelPreferencesChangedError
              ? errors.MODEL_PREFERENCES_CHANGED()
              : error instanceof ModelPreferencesConfigError
                ? errors.MODEL_PREFERENCES_CONFIG_INVALID({ message: error.message })
                : undefined,
        ),
      ),
      targetOrder: os.models.targetOrder.handler(() => modelPreferences.targetOrder()),
      saveTargetOrder: os.models.saveTargetOrder.handler(({ input, errors }) =>
        translating(
          () => modelPreferences.saveTargetOrder(input),
          (error) =>
            error instanceof ModelPreferencesChangedError
              ? errors.MODEL_PREFERENCES_CHANGED()
              : error instanceof ModelPreferencesConfigError
                ? errors.MODEL_PREFERENCES_CONFIG_INVALID({ message: error.message })
                : undefined,
        ),
      ),
      catalog: os.models.catalog.handler(async ({ input }) => {
        const catalog = await modelCatalog.catalog(input);
        const scope = {
          kind: input.scope.kind,
          profileId: input.scope.profileId,
          ...(input.acpAgentId === undefined ? {} : { acpAgentId: input.acpAgentId }),
        };
        return {
          ...catalog,
          rememberedThinking: catalog.models.flatMap((model) => {
            const remembered = chat.rememberedChoice(scope, model);
            if (remembered.level === null && remembered.variant === null) return [];
            return [
              {
                model: { provider: model.provider, id: model.id },
                ...(remembered.level === null ? {} : { level: remembered.level }),
                ...(remembered.variant === null ? {} : { variant: remembered.variant }),
              },
            ];
          }),
        };
      }),
      thinking: os.models.thinking.handler(({ input }) =>
        chat.rememberedChoice(
          {
            kind: input.scope.kind,
            profileId: input.scope.profileId,
            ...(input.acpAgentId === undefined ? {} : { acpAgentId: input.acpAgentId }),
          },
          input.model,
        ),
      ),
      memory: os.models.memory.handler(({ signal }) => chat.watchModelMemory(signal)),
      select: os.models.select.handler(({ input }) => chat.selectModelMemory(input)),
    },
    config: {
      watch: os.config.watch.handler(({ signal }) => config.watch(signal)),
      update: os.config.update.handler(({ input, errors }) =>
        translating(
          () => config.update(input.expectedRevision, input.patch),
          (error) => {
            if (error instanceof ConfigChangedError) return errors.CONFIG_CHANGED();
            if (error instanceof ConfigInvalidError)
              return errors.CONFIG_INVALID({ data: { message: error.message } });
            if (error instanceof ConfigValidationError)
              return errors.CONFIG_VALIDATION_FAILED({ data: { problems: error.problems } });
            return undefined;
          },
        ),
      ),
    },
    secrets: {
      list: os.secrets.list.handler(() => ({ names: secrets.list() })),
      set: os.secrets.set.handler(({ input, errors }) =>
        translating(
          () => {
            secrets.set(input.name, input.value);
            config.refresh();
            return { name: input.name };
          },
          (error) =>
            error instanceof SecretInvalidError
              ? errors.SECRET_INVALID({ data: { message: error.message } })
              : undefined,
        ),
      ),
      delete: os.secrets.delete.handler(({ input, errors }) =>
        translating(
          () => {
            const deleted = secrets.delete(input.name);
            config.refresh();
            return { deleted };
          },
          (error) =>
            error instanceof SecretInvalidError
              ? errors.SECRET_INVALID({ data: { message: error.message } })
              : undefined,
        ),
      ),
    },
    projects: {
      directories: os.projects.directories.handler(({ input, signal, errors }) =>
        translating(
          () => projects.directories(input.path, signal),
          (error) =>
            errors.DIRECTORY_UNREADABLE({
              data: {
                message:
                  error instanceof Error ? error.message : "Cannot read this server directory.",
              },
            }),
        ),
      ),
      add: os.projects.add.handler(({ input, errors }) =>
        translating(
          () => projects.add(input.path),
          (error) => {
            if (error instanceof NotAGitRepositoryError)
              return errors.NOT_A_GIT_REPOSITORY({ data: { path: error.path } });
            if (error instanceof ProjectExistsError)
              return errors.PROJECT_EXISTS({ data: { id: error.id } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      remove: os.projects.remove.handler(({ input, errors }) =>
        translating(
          () => projects.remove(input.id),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof HasLiveTerminalsError) return errors.HAS_LIVE_TERMINALS();
            return undefined;
          },
        ),
      ),
      setPinned: os.projects.setPinned.handler(({ input, errors }) =>
        translating(
          () => projects.setPinned(input.id, input.pinned),
          (error) =>
            error instanceof ProjectNotFoundError
              ? errors.PROJECT_NOT_FOUND({ data: { id: error.id } })
              : undefined,
        ),
      ),
      branches: os.projects.branches.handler(({ input, errors }) =>
        translating(
          () => projects.branches(input.id),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      baseRefs: os.projects.baseRefs.handler(({ input, errors }) =>
        translating(
          () => projects.baseRefs(input.id),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      resolveIssue: os.projects.resolveIssue.handler(({ input, errors, signal }) =>
        translating(
          () =>
            projects.resolveIssue(
              input.projectId,
              { url: input.url, provider: input.provider },
              signal,
            ),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof InvalidIssueUrlError)
              return errors.ISSUE_URL_INVALID({ data: { message: error.message } });
            if (error instanceof IssueProviderRequiredError)
              return errors.ISSUE_PROVIDER_REQUIRED({ data: { host: error.host } });
            if (error instanceof IssueHostUntrustedError)
              return errors.ISSUE_HOST_UNTRUSTED({
                data: { provider: error.provider, host: error.host },
              });
            if (error instanceof IssueUnsupportedPortError)
              return errors.ISSUE_UNSUPPORTED_PORT({
                data: { provider: error.provider, host: error.host },
              });
            if (error instanceof IssueCliMissingError)
              return errors.ISSUE_CLI_MISSING({ data: { command: error.command } });
            if (error instanceof IssueAuthRequiredError)
              return errors.ISSUE_AUTH_REQUIRED({ data: { provider: error.provider } });
            if (error instanceof IssueFetchTimeoutError)
              return errors.ISSUE_FETCH_TIMEOUT({ data: { provider: error.provider } });
            if (error instanceof IssueResponseInvalidError)
              return errors.ISSUE_RESPONSE_INVALID({ data: { provider: error.provider } });
            if (error instanceof IssueFetchFailedError)
              return errors.ISSUE_FETCH_FAILED({
                data: { provider: error.provider, message: error.message },
              });
            return undefined;
          },
        ),
      ),
      watch: os.projects.watch.handler(({ signal }) => projects.watch(signal)),
    },
    tasks: {
      create: os.tasks.create.handler(({ input, errors, context }) =>
        translating(
          () => tasks.create(input, context.principal.id),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            if (error instanceof ChatAttachmentUnknownError)
              return errors.CHAT_ATTACHMENT_UNKNOWN({ data: { id: error.attachmentId } });
            if (error instanceof TaskAttachmentsUnsupportedError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            return launchError(error, errors);
          },
        ),
      ),
      importSession: os.tasks.importSession.handler(({ input, errors }) =>
        translating(
          () => imports.importSession(input),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            return importError(error, errors) ?? launchError(error, errors);
          },
        ),
      ),
      setState: os.tasks.setState.handler(({ input, errors }) =>
        translating(
          () => tasks.setState(input.id, input.state),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      snooze: os.tasks.snooze.handler(({ input, errors }) =>
        translating(
          () => tasks.snooze(input.id, input.snoozedUntil),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (
              error instanceof SnoozeTimeError ||
              error instanceof TaskNeedsUserError ||
              error instanceof SettledTaskSnoozeError
            )
              return errors.BAD_REQUEST({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      unsnooze: os.tasks.unsnooze.handler(({ input, errors }) =>
        translating(
          () => tasks.unsnooze(input.id),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      rename: os.tasks.rename.handler(({ input, errors }) =>
        translating(
          () => tasks.rename(input.id, input.title),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof BlankTaskTitleError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      remove: os.tasks.remove.handler(({ input, errors }) =>
        translating(
          () => tasks.remove(input.id, input.force ?? false, input.workspaceRevision),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof WorktreeDirtyError)
              return errors.WORKTREE_DIRTY({ data: { files: error.files } });
            if (error instanceof WorkspaceChangedError) return errors.WORKSPACE_CHANGED();
            // The removal is a workspace teardown and has no terminal code of its own: GIT_FAILED
            // carries the sentence verbatim, so the dialog names the terminal that did not close
            // without a new protocol error.
            if (error instanceof TerminalCloseFailedError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      markSeen: os.tasks.markSeen.handler(({ input, errors }) =>
        translating(
          () => tasks.markSeen(input.id),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      watch: os.tasks.watch.handler(({ signal }) => tasks.watch(signal)),
    },
    sessions: {
      start: os.sessions.start.handler(({ input, errors }) =>
        translating(
          () =>
            sessions.start(input.taskId, input.kind, input.size, {
              profileId: input.profileId,
              acpAgentId: input.acpAgentId,
              expectedProfileRevision: input.expectedProfileRevision,
              model: input.model,
              expectedModel: input.expectedModel,
              thinking: input.thinking,
            }),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            if (error instanceof TaskAgentExistsError)
              return errors.TASK_AGENT_EXISTS({
                data: { taskId: error.taskId, sessionId: error.sessionId },
              });
            return launchError(error, errors);
          },
        ),
      ),
      importCandidates: os.sessions.importCandidates.handler(({ input, errors }) =>
        translating(
          () => imports.listCandidates(input),
          (error) => {
            if (error instanceof ProjectNotFoundError)
              return errors.PROJECT_NOT_FOUND({ data: { id: error.id } });
            return importError(error, errors) ?? launchError(error, errors);
          },
        ),
      ),
      restart: os.sessions.restart.handler(({ input, errors }) =>
        translating(
          () => sessions.restart(input.id, input.size),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof AlreadyRunningError) return errors.ALREADY_RUNNING();
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            return launchError(error, errors) ?? chatError(error, errors);
          },
        ),
      ),
      stop: os.sessions.stop.handler(({ input, errors }) =>
        translating(
          () => sessions.stop(input.id),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      remove: os.sessions.remove.handler(({ input, errors }) =>
        translating(
          () => sessions.remove(input.id),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      setLabel: os.sessions.setLabel.handler(({ input, errors }) =>
        translating(
          () => sessions.setLabel(input.id, input.label),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      watch: os.sessions.watch.handler(({ signal }) => sessions.watch(signal)),
    },
    chat: {
      // The build fact comes from the chat service, so this router never
      // decides by agent kind; a session without a live frontend gets `CHAT_UNAVAILABLE` with the
      // reason a client can act on, never an ended iterator.
      capabilities: os.chat.capabilities.handler(() => ({ drivers: chat.capabilities() })),
      commandsCatalog: os.chat.commandsCatalog.handler(({ input }) =>
        commandCatalog.catalog(input),
      ),
      history: os.chat.history.handler(({ input, errors }) =>
        translating(
          () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            return chat.history(subject, {
              subagentId: input.subagentId,
              beforeSeq: input.beforeSeq,
              limit: input.limit,
            });
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      subagents: os.chat.subagents.handler(({ input, errors }) =>
        translating(
          () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            return chat.subagents(subject);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      watch: os.chat.watch.handler(({ input, errors, signal }) => {
        const subject = sessions.chatSubject(input.sessionId);
        if (!subject) throw errors.SESSION_NOT_FOUND({ data: { id: input.sessionId } });
        return translating(
          () => chat.watch(subject, input.after, signal, input.epoch, input.subagentId),
          (error) => chatError(error, errors),
        );
      }),
      send: os.chat.send.handler(({ input, errors }) =>
        translating(
          async () => {
            const acceptedAt = Date.now();
            const subject = await sessions.resumeChatForSend(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            if (input.subagentId !== undefined) {
              if (delegation === undefined) {
                throw new ChatUnavailableError("subagent delegation is unavailable", "no-driver");
              }
              if (input.attachmentIds !== undefined && input.attachmentIds.length > 0) {
                throw new ChatAttachmentUnknownError(input.attachmentIds[0]!);
              }
              return delegation.message(input.sessionId, input.subagentId, input.text, {
                mode: input.mode,
              });
            }
            return chat.send(
              subject,
              input.text,
              input.mode,
              input.attachmentIds,
              acceptedAt,
              input.reviewComments,
            );
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      cancelQueued: os.chat.cancelQueued.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            return chat.cancelQueued(subject, input.id);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      editQueued: os.chat.editQueued.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            return chat.editQueued(
              subject,
              input.id,
              input.text,
              input.attachmentIds,
              input.expectedRevision,
              input.reviewComments,
            );
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      sendQueuedNow: os.chat.sendQueuedNow.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            return chat.sendQueuedNow(subject, input.id);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      retryQueuedSwitch: os.chat.retryQueuedSwitch.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            await chat.retryQueuedSwitch(subject, input.id);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      abort: os.chat.abort.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            if (input.subagentId !== undefined) {
              if (delegation === undefined) {
                throw new ChatUnavailableError("subagent delegation is unavailable", "no-driver");
              }
              await delegation.cancel(input.sessionId, input.subagentId);
              return;
            }
            await chat.abort(subject);
            await delegation?.stopAllForSession(input.sessionId);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      respond: os.chat.respond.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            const outcome =
              input.subagentId !== undefined
                ? (() => {
                    if (delegation === undefined) {
                      throw new ChatUnavailableError(
                        "subagent delegation is unavailable",
                        "no-driver",
                      );
                    }
                    return delegation.respond(
                      input.sessionId,
                      input.subagentId,
                      input.requestId,
                      input.value,
                    );
                  })()
                : chat.respond(subject, input.requestId, input.value);
            await wakeTaskForSession(input.sessionId);
            return outcome;
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      declinePermissions: os.chat.declinePermissions.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            const outcome = await chat.declinePermissions(subject, input.requestIds);
            if (outcome.declinedIds.length > 0) {
              await wakeTaskForSession(input.sessionId);
            }
            return outcome;
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      setModel: os.chat.setModel.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            await chat.setModel(
              subject,
              input.model,
              input.level,
              input.variant,
              input.expectedMemory,
            );
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      stageSwitch: os.chat.stageSwitch.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            await chat.stageSwitch(subject, input.target);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      reload: os.chat.reload.handler(({ input, errors }) =>
        translating(
          () => sessions.reloadChat(input.sessionId),
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      setReasoning: os.chat.setReasoning.handler(({ input, errors }) =>
        translating(
          async () => {
            const subject = sessions.chatSubject(input.sessionId);
            if (!subject) throw new SessionNotFoundError(input.sessionId);
            await chat.setReasoning(subject, input.level);
          },
          (error) =>
            error instanceof SessionNotFoundError
              ? errors.SESSION_NOT_FOUND({ data: { id: error.id } })
              : chatError(error, errors),
        ),
      ),
      switchProvider: os.chat.switchProvider.handler(({ input, errors }) =>
        translating(
          () =>
            sessions.switchChatProvider(
              input.sessionId,
              input.target,
              input.text,
              input.attachmentIds,
              input.reviewComments,
            ),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            return launchError(error, errors) ?? chatError(error, errors);
          },
        ),
      ),
      retrySwitch: os.chat.retrySwitch.handler(({ input, errors }) =>
        translating(
          () => sessions.retryChatProviderSwitch(input.sessionId),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            return launchError(error, errors) ?? chatError(error, errors);
          },
        ),
      ),
      retryFirstTurn: os.chat.retryFirstTurn.handler(({ input, errors }) =>
        translating(
          () => sessions.retryFirstTurn(input.sessionId, input.target),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            return launchError(error, errors) ?? chatError(error, errors);
          },
        ),
      ),
      search: os.chat.search.handler(({ input }) => ({
        results: chat.search({
          query: input.query,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        }),
      })),
      fork: os.chat.fork.handler(({ input, errors }) =>
        translating(
          () => sessions.forkChat(input),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof AgentNotFoundError)
              return errors.AGENT_NOT_FOUND({ data: { command: error.command } });
            return launchError(error, errors) ?? chatError(error, errors);
          },
        ),
      ),
      rewind: os.chat.rewind.handler(({ input, errors }) =>
        translating(
          () => sessions.rewindChat(input),
          (error) => {
            if (error instanceof SessionNotFoundError)
              return errors.SESSION_NOT_FOUND({ data: { id: error.id } });
            return chatError(error, errors);
          },
        ),
      ),
    },
    changes: {
      watch: os.changes.watch.handler(({ signal }) => changes.watch(signal)),
      files: os.changes.files.handler(({ input, errors }) =>
        translating(
          () => changes.files(input.id, input.compare),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof InvalidGitRefError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      diff: os.changes.diff.handler(({ input, errors }) =>
        translating(
          () => changes.diff(input.taskId, input.path, input.workspaceRevision, input.compare),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof InvalidGitRefError)
              return errors.BAD_REQUEST({ data: { message: error.message } });
            if (error instanceof ChangeFileUnknownError)
              return errors.CHANGES_FILE_UNKNOWN({ data: { path: error.path } });
            if (error instanceof WorkspaceChangedError) return errors.WORKSPACE_CHANGED();
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      refs: os.changes.refs.handler(({ input, errors }) =>
        translating(
          () => changes.refs(input.taskId, input.workspaceRevision),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof WorkspaceChangedError) return errors.WORKSPACE_CHANGED();
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      finish: os.changes.finish.handler(({ input, errors }) =>
        translating(
          () => changes.finish(input.id),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
      stage: os.changes.stage.handler(({ input, errors }) =>
        translating(
          () => changes.stage(input.id, input),
          (error) => changesWriteError(error, errors),
        ),
      ),
      commit: os.changes.commit.handler(({ input, errors }) =>
        translating(
          () => changes.commit(input.id, input.message, input.workspaceRevision),
          (error) => changesWriteError(error, errors),
        ),
      ),
      push: os.changes.push.handler(({ input, errors }) =>
        translating(
          () => changes.push(input.id, input),
          (error) => changesWriteError(error, errors),
        ),
      ),
      createPullRequest: os.changes.createPullRequest.handler(({ input, errors }) =>
        translating(
          () => changes.createPullRequest(input.id, input),
          (error) => changesWriteError(error, errors),
        ),
      ),
      pullRequest: os.changes.pullRequest.handler(({ input, errors }) =>
        translating(
          () => changes.pullRequest(input.id, input.refresh === true),
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            if (error instanceof GitError)
              return errors.GIT_FAILED({ data: { message: error.message } });
            return undefined;
          },
        ),
      ),
    },
    files: {
      resolve: os.files.resolve.handler(({ input, errors }) =>
        translating(
          () => files.resolve(input.scope, input.paths),
          (error) => localFileError(error, errors),
        ).then((results) => ({ results })),
      ),
      search: os.files.search.handler(({ input, errors }) =>
        translating(
          () => files.search(input.scope, input.query, input.limit),
          (error) => localFileError(error, errors),
        ),
      ),
      read: os.files.read.handler(({ input, errors }) =>
        translating(
          () => files.read(input.scope, input.path),
          (error) => localFileError(error, errors),
        ),
      ),
      readText: os.files.readText.handler(({ input, errors }) =>
        translating(
          () => files.readText(input.scope, input.path),
          (error) => localFileError(error, errors),
        ),
      ),
      list: os.files.list.handler(({ input, errors }) =>
        translating(
          () => files.list(input.scope, input.path),
          (error) => localFileError(error, errors),
        ),
      ),
      openEditor: os.files.openEditor.handler(({ input, errors }) =>
        translating(
          () =>
            files.openEditor(input.scope, input.path, {
              line: input.line,
              column: input.column,
              size: input.size,
            }),
          (error) => localFileError(error, errors),
        ),
      ),
    },
    terminals: {
      list: os.terminals.list.handler(() => terminals.list()),
      create: os.terminals.create.handler(({ input, errors }) =>
        translating(
          async () => {
            if (input.taskId !== undefined) {
              const task = tasks.get(input.taskId);
              const cwd = input.cwd ?? task.workspacePath;
              if (!(await workspaceExists(cwd))) {
                throw errors.BAD_REQUEST({ data: { message: workspaceMissingMessage(cwd) } });
              }
              if (task.state === "settled" || task.snoozedUntil !== null) {
                tasks.taskActivated(task.id);
              }
              return terminals.create({
                ...input,
                taskId: task.id,
                cwd,
                env: { ...input.env, CORRAL_TASK_ID: task.id },
              });
            }
            return terminals.create(input);
          },
          (error) => {
            if (error instanceof TaskNotFoundError)
              return errors.TASK_NOT_FOUND({ data: { id: error.id } });
            return undefined;
          },
        ),
      ),
      close: os.terminals.close.handler(async ({ input, errors }) => {
        if (!(await terminals.close(input.id))) throw errors.NOT_FOUND({ data: { id: input.id } });
      }),
      setLabel: os.terminals.setLabel.handler(({ input, errors }) => {
        const renamed = terminals.setLabel(input.id, input.label);
        if (!renamed) throw errors.NOT_FOUND({ data: { id: input.id } });
        return renamed;
      }),
      watch: os.terminals.watch.handler(({ signal }) => terminals.watch(signal)),
    },
  });
}
