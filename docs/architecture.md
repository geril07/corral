# Architecture

The boundaries below constrain changes across Corral's server, clients and agent integrations.
They explain the guarantees to preserve and why they exist; code and tests own APIs and feature
details. UI interaction rules are in [UI kit](ui-kit.md), and engineering rules are in
[Engineering](engineering.md).

## Ownership and lifetime

The long-lived server owns projects, tasks, sessions, PTYs, Git, agent processes and chat state.
Browser and Electron attach using the same web client; closing a client must not stop the server's
work. A future mobile or remote client is another client, not an owner of the server's workspace or
credentials. The local trust boundary below is not remote authentication.

A session persists across a server restart, but its PTY does not: a previously running shell starts
fresh and an agent resumes its native conversation. A stopped or exited session stays stopped.
Settling a task only changes its shelf state; it must not stop sessions or discard work. Returning
it to the active list starts nothing.

Snooze is an overlay on the active state, not a third state: the server stores the wake instant,
and every client derives whether it still applies from that instant, its own clock and the task's
agent statuses. Nothing sweeps an expired snooze, so a stale field is inert rather than a leftover
timer to reconcile.

A generated task title must not overwrite a title the user chose or accepted from an issue.

## Configuration ownership

Configuration has two ownership poles, never merged.

**Per-server** is one autonomous host: `<configDir>/settings.json` and `<configDir>/models.json`
are sparse, pretty JSON shared by every client of that server, and their camelCase keys follow the
protocol's schema. Both files are secret-free, so they are safe to commit to dotfiles. Secret
material lives host-locally under `<dataDir>/secrets/` and operational state in `<dataDir>/corral.db`;
neither is shared configuration. A server never replicates configuration to another server: in a
multi-server setup each host keeps its own paths, agents, profiles, settings, models and secrets.

**Per-device** is the client's own storage. `localStorage` is either device-global (appearance and
chrome layout, which apply to every server opened on that device) or server-scoped (per-task screen
splits, unsent drafts and terminal-chat recovery, tied to one server's entities). `sessionStorage`
holds the tab's connection target and access token. A client never writes another device's local
state.

Keymap resolution belongs to the client even though the raw overrides are per-server:
`settings.json` carries `keys` as strings, and each client applies its own action IDs, defaults,
conflict rules and host-aware browser-reserved warnings. The server checks only the file's
structure, so a keybinding change no longer changes the wire format.

Shared model visibility is a presentation preference, not access control: hiding a model must not
change an existing session. Model preferences live in `models.json`, separate from `settings.json`,
so saving them does not rewrite the launch configuration. The
[configuration ownership decision](decisions/0003-configuration-ownership.md) records why these
poles and storage choices are separate.

## Terminal and chat

Structured chat is the primary agent interface; terminal agents are a minimal, reliable PTY mode
(launch, resume, status and native MCP wiring where supported) without feature parity with chat.
Task-level capabilities—checkout lifecycle, Git changes, pull requests, issues and plain
shells—apply equally to both. The
[chat-primary decision](decisions/0004-chat-primary-and-task-boundaries.md) records the boundary
and why live-PTY workarounds are avoided.

The server ingests terminal output and agent status even with no client attached. Control uses
typed RPC; terminal output uses a separate binary stream with credit-based backpressure. Browsers
cannot apply receive backpressure to WebSockets, and terminal output must not block control
traffic. On attach, the server sends a terminal snapshot before live output. The
[snapshot decision](decisions/0001-terminal-snapshots.md) records the tradeoff.

Terminal and chat are views of the same agent session, not separate conversations. The server
projects native protocols into Corral's chat contract for clients to render; the native agent's
session remains the conversation, not a second authoritative transcript. A task's initial prompt
must not be repeated on resume, which could cause the agent to redo work.

Chat model and reasoning changes and prompts are ordered per live frontend across clients. A
model-and-reasoning choice may partly succeed: its streamed state is marked pending until both
commands finish, and a reasoning refusal does not undo an accepted model change. Abort and answers
to agent requests do not wait behind that queue, because they may be needed to unblock the agent.

A chat's model and reasoning choice belongs to the session, not to a client: the server keeps it in
the database and applies it at a turn boundary, so a running turn keeps the model it started on and
only a later turn changes. A follow-up message is Corral's queue, not the agent's own: it is stored
with the choice in effect when it was queued and starts as a distinct turn after a settled one.
Initial, ordinary and queued prompts are recorded before dispatch. A later turn and model application
need a delivery receipt and a reliable boundary; either may arrive first. A boundary correlated to
the prompt also proves delivery if the receipt was lost. pi checks idle state after `agent_settled`,
invalidating the check for new activity and waiting for compaction, retries and steer acknowledgements.
Codex matches `turn/completed` to the `turn/start` response's turn ID; Claude matches the input UUID
on its result. OpenCode matches inbox delivery to the prompt ID, then waits for a later durable
execution outcome; shutdown interruption is not an outcome because the native execution may resume.
Missing or ambiguous evidence pauses later turns rather than treating a stale event as proof. A refusal
is distinct from a transport failure, which may have delivered the prompt. The
server never retries an uncertain prompt automatically. A crash or frontend exit leaves in-flight
text visible, distinguishing unknown delivery from accepted delivery with an unknown boundary.
Stopping a frontend is not proof that a shared native server stopped its turn. On pi's exclusive
handoff, the previous writer is stopped before a replacement opens the session. The replacement may
unblock later turns only after a generation-checked native idle probe; this neither attributes the
old prompt to a history item nor proves its outcome or reverses side effects. Its text and delivery
uncertainty stay visible, and formerly queued messages are not restarted. A busy or unanswered probe,
and shared native servers without a correlated recovery boundary, remain blocked. Claude Code 2.1.330 echoed prompt UUIDs in
two isolated turns with a local model stub; a version or turn without an echo remains unconfirmed.
This is at-most-once dispatch from Corral, not exactly-once execution.
A thinking level is remembered per agent, profile and model. For pi, Claude and OpenCode it is the
last explicitly chosen value the live agent confirmed: pi's read-back, Claude's accepted set
command, or OpenCode's accepted model/variant write. A catalog answer, a refusal, a remembered or
fallback value, an automatically reused selection, and a confirmation for another choice never
replace it. Codex has no exact read-back for an effort, so its last explicit choice is stored as the
user's preference immediately, even when it is later refused; that preference is not evidence of
what ran. Rows written before that provenance existed stay as data but are not applied, so the queue
and task records survive without an unconfirmed value becoming a choice. A level or variant the live
driver no longer offers stays remembered without being applied or replaced, and a failed, partial or
stale discovery is not evidence that it was removed. While the live report does not offer it, the
session state says so and the server refuses to start a turn on that selection rather than
delivering it on another value. For an unavailable remembered Codex level, the model-only turn uses
Codex's own default where the driver can establish it safely; memory is kept. The choice is separate
from the launch snapshot on purpose: the snapshot records how the conversation was opened, while
these rows record what its next turn should run. pi resumes without the snapshot's model flags;
otherwise the original launch choice can override the conversation's subsequent choice. A selection
without an explicit or remembered level sends no thinking command; it does not claim that a native
default is known or that an existing level was reset. Pi 1.5.2 and 1.6.0 reset to the configured
native level when `set_model` runs, but the reported level rather than an assumed cross-version reset
remains the evidence for the running model.
Before starting a chat, an explicit level or variant is carried in the launch selection. pi, Claude
and Codex apply it through the live driver before the first prompt; a remembered level is restored
only when the new frontend reports that it is offered. OpenCode carries the choice on the
conversation and applies it immediately before the prompt. A session row and its selection precede
frontend startup so a fast initial prompt cannot outrun their durable records.
OpenCode's named variants are request overlays, not thinking levels: the contract exposes only their
names and the native `Default` (no overlay), never their headers or bodies. An explicit `Default` is
distinct from an untouched variant and from an unknown one. Because startup model snapshots can
precede asynchronous plugin loading, two equal snapshots are reported as partial rather than as
proof that a model disappeared.

Codex 0.166.0's `turn/start` model and effort overrides affect subsequent turns as well. In an
isolated local-provider probe, an omitted effort inherited the previous turn's explicit effort even
after changing models. The app-server also forwarded both `off` and an arbitrary effort that its
catalog did not offer; a successful turn start is therefore not validation of an effort. Codex
validates a captured choice against its live model list before dispatch and sends it on that turn,
without applying a later choice to a running turn or steer. Omission does not claim a reset to the
catalog default. A model-only turn is refused when its inherited effort is unknown or not offered;
the user can choose an offered effort. A configured launch with no selection stays native.

Native agent behavior determines whether views can attach to one live agent server or must hand
off serially. A handoff-only driver must stop the previous writer before starting the next; pi,
for example, does not lock its session file. Switching such a busy session can lose in-flight
state. For a both-live driver, two frontends may instead be clients of the same agent server.
Switching such a session from an idle terminal to chat waits for chat's own readiness before the
terminal leg is closed, so a failed attach leaves the terminal as it was; the terminal view then
starts a fresh client on the same conversation. That attach also reads the native session's current
model, because the terminal may have changed it while chat was not shown. The native model wins over
the choice saved before the terminal; the saved next-turn choice is dropped from live and durable
state, while queued rows keep the selection each captured. If the native model cannot be read, the
session reports no model and later sends inherit the native session without a model or effort
override. An explicit choice made after the handoff applies normally. Use the driver's declared
capabilities rather than applying one rule to every agent.

OpenCode shares one server among sessions of a Corral run. The first client starts it with that
launch's command, working directory and environment; subsequent clients join it. Sessions use
their own workspace for scoped API work, but the effects of each workspace's native OpenCode
configuration on the shared server have not been established. Changing profile or workspace
handling must account for this shared process. Codex instead uses a server per session. See
[`opencode-server.ts`](../apps/server/src/chat/opencode-server.ts) and
[`chat-driver.ts`](../apps/server/src/chat/chat-driver.ts).

An OpenCode terminal launch and chat prompt dispatch reserve the session against each other until
the terminal is live or the dispatch's receipt has answered (accepted, refused or unknown). Unknown
prompt delivery remains a durable refusal to open the terminal, including without a chat frontend.
An ambiguous model-switch response is different: the prompt was not sent, but a late native write
may still change the session. An unexpected 2xx answer to the 204-only switch is that case, not a
refusal. Both terminal launch and later chat dispatch are refused for that native server generation.
The shared server's exit, not frontend exit or a later read, ends that model-write uncertainty. The
204 completion boundary is based on the OpenCode 2.2.5 source, not a cross-version promise.

## Workspace data

A task's workspace is a binding, not the directory an agent started in. An authorized agent may
attach an existing worktree of the task's project: the task keeps that path and the branch checked
out there for task-level Git reads and writes and for new sessions, while every stored session keeps
the launch directory it started in, including across a restart. A resumed agent therefore continues
its conversation where it was, never in the attached checkout, and an attached worktree stays
external: the task does not own it and no removal, failure or sweep deletes it. A task still in the
project's main checkout may instead create a Corral-owned worktree under the configured root
(`corral_create_worktree`, `ownsWorktree = true`). Either way it binds at most one worktree at
runtime, a worktree belongs to one task, and running sessions keep their `launchCwd`. Chat file
references resolve, preview and open in their session's launch directory; a path missing there is
missing, rather than being read from the task's new binding. Task Git writes and removal carry the
workspace revision the client confirmed, so a workspace that moved on refuses the write instead of
applying it elsewhere. The tools that attach or create a worktree are scoped to the launch that
received its credential; they cannot name another task, and the token dies with that launch. See
[`session-tools.ts`](../apps/server/src/mcp/session-tools.ts) and
[`task-service.ts`](../apps/server/src/tasks/task-service.ts).

A task does not own the main checkout or another task's files. Only a worktree owned by the task
may be removed with it. Removal refuses local changes, including ignored files, unless forced, and
never deletes the branch. A failed creation may undo only the worktree and new branch made by that
attempt while no task row owns them; a failure to launch after the row exists keeps the worktree.

Scratch directories and their files survive task removal and failed creation: user data can arrive
even before a task row exists. Scratch is not initialized as Git, and its Git operations must not
walk up into an unrelated ancestor repository. See
[`task-service.ts`](../apps/server/src/tasks/task-service.ts) and
[`changes-rpc.test.ts`](../apps/server/src/changes/changes-rpc.test.ts).

## Profiles and discovery

Profiles are launch choices, **not** sandboxes or account boundaries. An agent inherits the server
environment and can access the user's native agent configuration and credentials. A profile's
nonsecret choices are snapshotted for a session so editing it does not silently change an existing
conversation. Its environment entries are references only: `fromEnv` names a server variable and
`secretRef` names a file under `<dataDir>/secrets/`; `settings.json` stores no literal values. Both
are resolved fresh at launch and at restart, so a rotated variable or secret applies without copying
plaintext into the session record or SQLite. A missing reference refuses the launch instead of
silently using ambient credentials. Resolved secret values must not enter public descriptors, RPC
responses, logs or diagnostics.

Discovery may start native agents and load their plugins or extensions; a metadata-only probe is
not a sandbox and must not mutate a working session. Claude has no model-list command, so discovery
starts a separate SDK query with a never-yielding prompt, `persistSession: false`, no MCP and hooks
disabled, and reads `supportedModels()`. It sends no prompt and resumes no conversation, but native
settings, credentials and plugin loading can still have effects. The last successful list is cached
on disk per launch context and shown as stale after a failed refresh; there is no bundled fallback.
A failed discovery does not block an otherwise valid configured launch. Profile arguments are argv,
not a shell command. Launch and discovery apply the same agent-specific policy so extra arguments
cannot take over Corral's session, mode, resume or prompt controls. Unsupported arguments are
refused rather than silently dropped. See [`instance-args.ts`](../apps/server/src/agents/instance-args.ts) and
[`private-launch.ts`](../apps/server/src/sessions/private-launch.ts).

## Client–server boundary

Three independent axes, never merged:

- **Wire version.** `PROTOCOL_VERSION` answers whether two peers can decode each other. Tier 1
  requires exact equality and closes a mismatch with `4001`; bump it only when an older peer would
  misread a reply or fail to decode one.
- **Functional capabilities.** `server.info.features` names optional build functionality as
  `<area>.<name>.v<N>`. Clients ignore unknown strings. The rule is tolerant reads,
  capability-gated writes: never send a new optional request field to a server that does not
  advertise the capability.
- **Auth scopes.** A `Principal` resolved by the admission service answers who the caller is and
  what they may invoke. Scopes carry authority only: never infer feature support from them, and
  never grant authority from a feature flag.

Every RPC procedure and terminal frame re-resolves its principal, so revocation closes live
sockets with `4002` and aborts their watches. Terminal reads and writes have separate scopes
because a reader must not mutate the PTY that every attached viewer shares. The procedure-to-scope
map in [`rpc-router.ts`](../apps/server/src/transport/rpc-router.ts) is keyed by the contract's
paths, so a procedure without a scope fails type checking.

## Local trust boundary

The server can execute commands, so a hostile web page reaching loopback must not become a client.
The server generates a per-run access token and admits it before routing RPC or terminal sockets. A
request that does not name the access-token marker is refused with HTTP `401` before routing. One
that names it with a missing or wrong token completes the upgrade only to close `4002`: the client
learns to stop retrying, and no route or terminal id is revealed. The same OS user is trusted: this
is not isolation from processes that can read that user's endpoint file. The
[access-token decision](decisions/0002-local-client-access-token.md) records why `Origin` is not the
gate.

Desktop delivers the endpoint through its preload bridge only to the trusted top frame and blocks
unexpected navigation. Browser/dev bootstrap may take the access token from the URL **fragment**,
remove it before routing and keep it paired with its server URL; a stored access token must never
be sent to a different server. Do not put access tokens in request URLs or diagnostic logs. The
dev startup link includes the fragment and must be treated as a secret. See
[`bootstrap.ts`](../packages/client/src/bootstrap.ts) and
[`server-endpoint.ts`](../packages/protocol/src/server-endpoint.ts).

The native servers used for live handoff have their own local boundaries: OpenCode listens on
loopback with its per-run password; Codex uses a per-session Unix socket and a private directory,
not an unauthenticated network listener. These do not isolate code running as the same OS user.
See [`opencode-server.ts`](../apps/server/src/chat/opencode-server.ts) and
[`codex-server.ts`](../apps/server/src/chat/codex-server.ts).

Chat-supplied file paths are untrusted. File reads stay inside the task workspace, are bounded and
are anchored to the inode checked after path resolution; a symlink or file swap between check and
read must not escape the workspace. A local file link is an action to open or preview the file,
not a navigable URL. External links open outside the access-token-bearing desktop window. See
[`apps/server/src/files/`](../apps/server/src/files/) and
[`external-url.ts`](../packages/protocol/src/external-url.ts).

## Forge trust

Issue import is a read-only snapshot through the server host's authenticated `gh` or `glab`;
issue text is untrusted task context, not instructions or a shell argument. A host must be trusted
for the provider before import spawns a CLI: public hosts are recognized, and a self-hosted host
must match the project's remote or an operator host setting by host and API port. Local paths are
not remote hosts; a provider selection alone does not establish trust. If the CLI cannot address
the validated endpoint without losing its port, refuse the import rather than contact another
endpoint. An untrusted import is refused without preventing manual task creation.

A GitHub remote alone does not bind the operator's global GitHub tokens to that host: for a
remote-only custom host, strip those tokens and leave host-scoped CLI authentication in place.
Never pass one vendor's token variables to the other vendor's CLI. PR operations share the native
CLI and host-trust machinery, but are not the same operation: an untrusted or unbound destination
strips GitHub tokens rather than applying the issue-import refusal. See
[`issue-import.ts`](../apps/server/src/issues/issue-import.ts),
[`trusted-hosts.ts`](../apps/server/src/issues/trusted-hosts.ts) and
[`changes-service.ts`](../apps/server/src/changes/changes-service.ts).
