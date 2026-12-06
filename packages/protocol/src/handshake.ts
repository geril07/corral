import { z } from "zod";

/**
 * Bumped on any wire change a peer of the other version would misread. Version 2 introduced
 * the transport capability; version 3 the launch profile/model session fields; version 4 the
 * settings action and its binding; version 5 the optional task source in create and watch. A
 * version 4 server strips `source` as an unknown field, so a client must not reuse it. Version 4
 * clients are likewise refused instead of silently losing the new settings binding. Version 6
 * adds the task title source and `tasks.rename` plus the rename-task and session-number actions,
 * and the required task, naming and project settings in the config state: a version 5 server's
 * tasks have no title source, its config lacks those bindings and it never sends the settings, so
 * a version 5 client and a version 6 client each misread the other's replies. Version 7 adds the
 * sidebar-mode action, the server-owned task `seenAt` and the task's prompt and primary session:
 * a version 6 server strips the binding and the fields, has no `seen_at` column and answers
 * `tasks.markSeen` with an unknown procedure. Version 8 adds the toggle-sidebar action: a
 * version 7 server strips that binding from its exhaustive keys. Version 9 adds the `chat.*`
 * contract, `Session.view` and the pi chat driver (B1's migration gives every stored session a
 * view), `sessions.setView`, the abort-turn, change-model, change-reasoning and switch-view
 * actions, `[tasks] view = "chat"`, `[agents.<kind>]` with its `AGENT_DISABLED` refusal, and
 * `ConfigState.agents`: a version 8 server has no chat procedures at all, its sessions carry no
 * view, it strips those bindings from its exhaustive keys and its config has neither the agent
 * tables nor the availability list. Version 10 adds the per-agent capability record in
 * `chat.capabilities`: a version 9 server answers `{ drivers: AgentKind[] }`,
 * so a version 10 client asking for the record would receive a list of bare strings whose fields it
 * reads as absent, and its controls would claim a capability no driver declared. The same version 10
 * grew the `changes.*` read model (a task's changed files, one file's capped diff) and the `changes`
 * action with its binding: a version 10 daemon from before C4 answers neither procedure, so the
 * client's default binding for the action is all it has and the tab reports that this server does
 * not offer changes instead of showing an empty one.
 * grew C5's additions, both optional for a daemon already on 10: the `files.*` procedures
 * (`resolve`, `read`, `openEditor`) behind chat's local links, which an older 10 answers as unknown
 * procedures, and `ClientConfig.editor` (`[editor] command`) with the empty-command default, so a
 * client that reads it from an older 10 falls back to `$VISUAL`/`$EDITOR` exactly as the server does.
 * C6 grew 10's write path as well, with the same rule: `changes.finish`, `changes.stage`,
 * `changes.commit`, `changes.push`, `changes.createPullRequest` and `changes.pullRequest` are
 * procedures a daemon from before C6 answers as unknown, so the Changes tab says the action is
 * unavailable there and the badge stays absent instead of showing a write that never ran. Version
 * 11 requires the shared `models.watch/save/catalog` contract on every client. Version 12 adds the
 * focus-sidebar action: a version 11 server strips that binding from its exhaustive keys. Version
 * 13 requires server directory completions before project registration. Version 14 adds the
 * required `Project.defaultBaseBranch` and `Project.pinnedAt`, nullable task project/branch/
 * workspace ownership, and the model policy's `providerOrder`/`modelOrder`, plus
 * `projects.baseRefs`, and the working-area actions (close, toggle companion, move tab, focus
 * companion): a version 13 daemon's projects and tasks lack required fields, its model policy
 * lacks the order arrays `orderModels` reads, and it strips the new tab bindings from its
 * exhaustive keys, so its replies are refused rather than silently misread. Version 14 also
 * added a reopen-closed action and then removed it before release (the version 7 precedent:
 * the unreleased version is still the one shape). A 14 daemon from before the removal sends
 * that binding key; nothing parses `ConfigState` on the client, which rebuilds the record from
 * `ActionId.options`, so the key is dropped and the chord does nothing instead of the whole
 * reply being refused. Version 15 adds task snooze: two required task fields (`snoozedUntil`,
 * `snoozedAt`), `tasks.snooze` and `tasks.unsnooze`, and `ClientConfig.snooze` with its default.
 * A version 14 server's task rows lack the fields and answer both procedures as unknown, and its
 * config has no preset list, so the client would offer a menu whose every choice fails. Version 16
 * adds the required `ChatSessionState.context`: a version 15 daemon never sends a session's
 * context-window usage, so a 16 client would show no reading for a conversation the daemon could
 * have measured, and the refusal names the version instead. Version 17 adds the required
 * `ChatSessionState.turnStartedAt`/`turnEndedAt`: a version 16 daemon never sends them, so a 17
 * client's live `Working` row would carry no time and its last `Worked` row no duration, and the
 * refusal names the version instead. Version 18 carries per-model reasoning capabilities:
 * an older server would silently omit capabilities that the picker needs for a candidate model.
 * Version 19 adds the optional `CreateTaskInput.workspace.directory` basename and allows a create
 * with no title, source or prompt when the agent's view is explicitly `terminal`: a version 18
 * daemon strips the directory and creates under a different path, and refuses the promptless
 * create outright, so neither side may treat the other's answer as its own.
 * Version 20 refuses a switch from a busy terminal to chat at `sessions.setView`; an older daemon
 * would accept that write if the client's status was stale. The session reports when OpenCode
 * activity could not be confirmed, so the client can also explain that refusal.
 * Version 21 removes three entries from the exhaustive binding record. A version 20 daemon
 * would still reserve their chords and reject remapping a remaining command to one of them.
 * Version 22 carries the session's launch directory and binds file operations to their source and
 * Git writes to the task workspace the client saw. An older daemon would ignore that scope.
 * Version 26 adds a chat's per-turn model, thinking and OpenCode variant selection, the
 * server-owned queue with the choice each message captured, pre-launch model confirmation and
 * memory, each model's native catalog default and live model catalog status with explicit refresh.
 * A version 22 daemon
 * would apply a choice to the running turn and keep the queue client-side, so neither side may
 * treat the other's answer as its own. The model-choice branch used interim numbers 23–25 whose
 * contracts differ from this one; both are refused.
 * Version 27 adds terminal-backed chat: a client offers the Chat control and reads the running
 * TUI's conversation through `terminalChat.*`, which a version 26 daemon does not serve. It
 * requires the opaque `terminalChat.send` binding and returns `TERMINAL_CHAT_REFUSED` for guarded
 * refusals; a 26 daemon would treat the binding as an unknown field and answer `BAD_REQUEST`, so
 * neither peer may read the other's send result as its own.
 */
export const PROTOCOL_VERSION = 27;

/**
 * Every WebSocket URL carries the client's version as `?protocol=N`. The handshake lives in
 * the URL rather than in a first message because oRPC owns every message on the RPC socket.
 */
export const PROTOCOL_QUERY_PARAM = "protocol";

/**
 * On a mismatch the server completes the upgrade and closes with this code: browsers cannot
 * read an HTTP rejection of an upgrade, but they can read a close code and reason.
 */
export const PROTOCOL_MISMATCH_CLOSE_CODE = 4001;

/**
 * A request that presents the Corral marker with a wrong token is closed with this code after
 * the upgrade, so a client can name the refused capability and stop retrying. It is additive:
 * a peer from before the code existed treats it as an unknown close and retries, as it does
 * today. A request with no capability still gets an HTTP rejection before any routing.
 */
export const CAPABILITY_REFUSED_CLOSE_CODE = 4002;

export const ProtocolMismatchReason = z.object({ serverProtocolVersion: z.number().int() });
export type ProtocolMismatchReason = z.infer<typeof ProtocolMismatchReason>;

/**
 * The capability travels as a WebSocket subprotocol, never in the URL: browsers can set
 * subprotocols but not headers, and URLs end up in logs, diagnostics and Referer headers.
 * The marker is negotiated back so the token itself is not echoed in the response.
 */
export const CAPABILITY_SUBPROTOCOL = "corral.capability";

/**
 * A WebSocket subprotocol is an HTTP token (RFC 7230): a capability with a space or other
 * separator makes the browser's `WebSocket` constructor throw before any connection exists.
 */
const CAPABILITY_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isCapabilityToken(capability: string): boolean {
  // `$` also matches before a final newline, so compare the whole match with the input.
  return CAPABILITY_TOKEN.exec(capability)?.[0] === capability;
}

/** What a client offers when it opens a socket to a server. */
export function capabilityProtocols(capability: string): string[] {
  if (capability.length === 0) throw new Error("server capability is empty");
  if (!isCapabilityToken(capability)) {
    throw new TypeError("server capability is not a valid WebSocket token");
  }
  return [CAPABILITY_SUBPROTOCOL, capability];
}

/** Server side: the capability offered after the marker, if a client offered one. */
export function capabilityFromProtocols(protocols: Iterable<string>): string | undefined {
  const offered = [...protocols];
  const marker = offered.indexOf(CAPABILITY_SUBPROTOCOL);
  return marker === -1 ? undefined : offered[marker + 1];
}

/** Adds the protocol version to a server URL and a path such as `/rpc`. */
export function protocolUrl(serverUrl: string, path: string): string {
  const url = new URL(path, serverUrl);
  url.searchParams.set(PROTOCOL_QUERY_PARAM, String(PROTOCOL_VERSION));
  return url.toString();
}

/** Server side: `null` when the client speaks our version, else the close reason to send. */
export function checkProtocolVersion(url: URL): ProtocolMismatchReason | null {
  return url.searchParams.get(PROTOCOL_QUERY_PARAM) === String(PROTOCOL_VERSION)
    ? null
    : { serverProtocolVersion: PROTOCOL_VERSION };
}
