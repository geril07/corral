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

A chat session persists across a server restart: a previously running agent resumes its native
conversation, while a stopped or exited session stays stopped. Terminals are in-memory PTYs only:
they do not survive a server restart and are never reopened automatically on boot. Settling a task
only changes its shelf state; it must not stop sessions or close terminals. Returning it to the
active list starts nothing.

Snooze is an overlay on the active state, not a third state: the server stores the wake instant,
and every client derives whether it still applies from that instant, its own clock and the task's
agent statuses. A question that predates the snooze is deferred; a newer question, a permission or
sign-in wait, or a failure wakes the task. A user message or answer ends the snooze, while the
agent's own background work does not. Nothing sweeps an expired snooze, so a stale field is inert
rather than a leftover timer to reconcile.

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
splits and unsent drafts, tied to one server's entities). `sessionStorage`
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

Structured chat is the only agent surface. A task's agent always opens as chat, through its driver;
there is no second way to run it and no code path that opens a terminal for it. A terminal is a
plain shell the user opens by hand, runs anything inside and closes; whatever runs there is not a
Corral session, so it has no resume, status, import or scoped tools. Task-level
capabilities—checkout lifecycle, Git changes, pull requests and issues—apply to the task, not to a
session kind. The
[chat-only decision](decisions/0005-chat-only-agent-surface.md) records the boundary, what it
removed and the data consequence.

The server ingests terminal output even with no client attached. Control uses typed RPC; terminal
output uses a separate binary stream with credit-based backpressure. Browsers cannot apply receive
backpressure to WebSockets, and terminal output must not block control traffic. On attach, the
server sends a terminal snapshot before live output. A client claims and resizes the shared PTY
only on explicit user interaction (opening/auto-focusing a terminal, clicking or focusing into it,
or typing input); passively mounting a terminal, replaying a snapshot, or regaining tab visibility
never steals the PTY size from another device. The
[snapshot decision](decisions/0001-terminal-snapshots.md) records the tradeoff.

A session is always a structured chat agent (`Session`), persisted in SQLite and projecting the
native protocol into Corral's chat contract. Each task owns at most one main agent session
(`tasks.primary_session_id`); attempting to start a second independent agent session on the same
task is refused (`TASK_AGENT_EXISTS`). Plain shells and editor launches are separate in-memory
`Terminal` entities owned by the task (never `sessions` rows): they open immediately with no
restart across server reboots, clean up automatically when their process exits, and are discovered
by every client watching `terminals.watch`. An agent this build has
no chat driver for is refused when a task names it (`AGENT_CHAT_UNSUPPORTED`), never opened in a
terminal. For structured chat, the server owns a persistent projected timeline in
`corral.db` (`chat_scopes`, `chat_items`, `chat_attachments`, and `chat_runs`), with per-scope
`epoch` and monotonic `next_seq` replacing the former `sequence-floor.ts` files. A provider-native
subagent is a child `chat_scopes` row (`origin = 'provider_native'`, descriptor on the row) with its
own items, registered by the driver that reports it; it never adds a `sessions` row, its parent
scope cascades on deletion, and `chat.subagents` reads the tree without launching a driver. A
Corral-managed cross-provider subagent ([`delegation-manager.ts`](../apps/server/src/chat/delegation-manager.ts))
is spawned by a live structured chat parent through session-scoped `/mcp` tools (`corral_list_agents`,
`corral_delegate`, `corral_subagent_status`, `corral_subagent_message`, `corral_subagent_cancel`) into
a child `chat_scopes` row (`origin = 'corral_managed'`) paired with a `chat_subagent_runs` row—never
an extra `sessions` row. Delegation is strictly depth 1 (child MCP tokens never receive delegation
tools, and cross-session IDs are indistinguishable from missing). Optional `isolation: "worktree"`
branches from the task workspace's current `HEAD` under `<worktreeRoot>/subagents/<subagentId>`
(refused for non-Git scratch tasks); task or session removal deletes subagent worktree directories
while preserving their Git branches. Parent stop, abort, exit, or deletion cascade-stops all running
children, live children keep the task `Working` (or `Blocked` when awaiting a `user-request`), and
`notifyOnFinish` coalesces completions into the parent's `chat_queue`. Switching providers
inside a structured chat (`chat.switchProvider`) stages the target provider until the next message
(or queues behind a working turn in `chat_queue`), preflights the target before stopping the live
driver, ends the prior `chat_runs` row, inserts `ordinal + 1` under the same `session_id`, appends a
`provider-switch` divider, and delivers a budgeted, redacted `<chat-history-summary>` built from
SQLite. A truncated summary names the newest omitted item ids, and the agent reads them back through
the session-scoped `corral_read_history` MCP tool: it sees only its own session's active rows and
redacts the same secrets as the handoff builder. Historical `chat_runs` are never resumed natively;
switching back creates a new run with a fresh handoff. Post-cutover launch or dispatch failures mark the new run `failed` while keeping the
conversation intact and retryable via `chat.retrySwitch` without duplicating the handoff wrapper. A first
structured-chat launch that definitely fails before dispatch keeps the task, its claimed files and the intended
first turn; `chat.retryFirstTurn` sends that turn once on the same or an edited target, and an ambiguous
post-start failure never exposes that replay.
In-place `chat.setModel` updates `chat_runs.model` and the session's launch snapshot so restarts and
status cards reflect the model that actually ran. Stopped, exited, settled, and post-restart chat
sessions cold-open directly from SQLite via paged `chat.history` with zero provider launches and no
live `ChatTimeline` in RAM; sending a prompt to a stopped chat transparently resumes it. When a
scope has no persisted items, attaching a driver imports native history once; ordinary resume skips
re-importing history so persisted rows are never duplicated. An explicit `chat.reload` is the only
reconciliation path: it reopens the provider driver to refresh its environment, then compares native
prompt turns strictly against the active `run_id` segment and appends only trailing turns. A
diverged prefix (an external edit or rewind) leaves every saved item untouched; no focus, cold-open
or timer path reconciles. Live timelines retain only a bounded hot tail in memory
(`HOT_TAIL_LIMIT`), batch streaming text writes on a ~500 ms throttle (flushing immediately on item
settle, turn end, or close), enforce per-item byte budgets before persistence and wire delivery, and
drop from RAM when the driver stops or exits. Deleting a session or task cascades its timeline rows
and removes its disk-backed files under `<dataDir>/attachments/`. Chat attachments are uploaded and
downloaded over authenticated HTTP on the client listener (the same access-token or paired-device
boundary as RPC), stored once per `sha256` under owner-only `0o700`/`0o600` paths, and carried as
metadata-only `ChatAttachmentRef`s: `chat_items` never holds base64 bytes, and a blob is unlinked
only when neither an attachment row nor a staged-upload row references it. A task created with files stages them before
its session exists; the create mutation claims them to the new session inside the task mutation,
and the launch prompt carries the file references, so text and files reach the agent as one first
turn. A driver reads the confined blob at dispatch
and forwards it in its provider's native form. On startup and on a low-frequency timer the server
garbage-collects attachment files no row references after a grace window and retired rewind rows
past retention, and runs passive WAL checkpointing and FTS optimization so neither the database nor
the blob directory grows without bound. A task's initial prompt must not
be repeated on resume, which could cause the agent to redo work.
`chat.search` reads an FTS5 index of the active user, assistant and tool rows, kept in sync with
inserts, replacements and retirements and removed with its scope; `chat.fork` copies the active
conversation up to a message into a new task on the same workspace, which references that checkout
externally (`ownsWorktree = false`) so deleting the fork can never remove the source worktree, and
`chat.rewind` retires the conversation after a kept sequence, rotates the scope epoch and starts a
fresh run whose handoff is built only from the kept rows. Rewind never touches Git or workspace
files: it changes the projected conversation, not the work that conversation did. A fork clones the
source attachments' metadata with new ids on the same deduplicated blobs, so the copied images keep
working after the source session is deleted. Structured chat drivers ship for
Claude Code, pi, OpenCode and Antigravity; Antigravity speaks the Agent Client Protocol over a
provider-agnostic stdio client ([`acp-client.ts`](../apps/server/src/chat/acp-client.ts)).
A local ACP agent configured under `acpAgents.<id>` runs through the same driver
([`acp-driver.ts`](../apps/server/src/chat/acp-driver.ts)): its `command` is one executable spawned
without a shell, its `args` are the argv, its `env` holds the same name-only references a profile
uses, and its label names it in pickers and switch dividers. Being stdio ACP, it is structured chat
only, which is now the only way Corral runs an agent.

Chat model and reasoning changes and prompts are ordered per live frontend across clients. A
model-and-reasoning choice may partly succeed: its streamed state is marked pending until both
commands finish, and a reasoning refusal does not undo an accepted model change. Abort and answers
to agent requests do not wait behind that queue, because they may be needed to unblock the agent.

Chat clocks belong to the server's projection. Acceptance precedes queueing and dispatch; receipt
of final text can precede the end of work. The opening prompt owns the observed working interval,
so a steer has its own acceptance time but cannot restart the clock. A state event patches the
opener only if loaded: it may already be outside a client's page. Missing boundaries stay unknown
even after a restart. Neither native replay nor copying a row supplies evidence of an event time.

A chat's model and reasoning choice belongs to the session, not to a client: the server keeps it in
the database and applies it at a turn boundary, so a running turn keeps the model it started on and
only a later turn changes. A follow-up message is Corral's queue, not the agent's own: it is stored
with the choice in effect when it was queued and starts as a distinct turn after a settled one.
Initial, ordinary and queued prompts are recorded before dispatch. A later turn and model application
need a delivery receipt and a reliable boundary; either may arrive first. A boundary correlated to
the prompt also proves delivery if the receipt was lost. pi checks idle state after `agent_settled`,
invalidating the check for new activity and waiting for compaction, retries and steer acknowledgements.
Claude matches the input UUID on its result. OpenCode matches inbox delivery to the prompt ID, then
waits for a later durable execution outcome; shutdown interruption is not an outcome because the
native execution may resume.
Missing or ambiguous evidence pauses later turns rather than treating a stale event as proof. A refusal
is distinct from a transport failure, which may have delivered the prompt. The
server never retries an uncertain prompt automatically. A crash or frontend exit leaves in-flight
text visible, distinguishing unknown delivery from accepted delivery with an unknown boundary.
Stopping a frontend is not proof that a shared native server stopped its turn. On pi's exclusive
frontend, a restart or replacement stops the previous writer before the replacement opens the
session. The replacement may unblock later turns only after a generation-checked native idle probe;
this neither attributes the old prompt to a history item nor proves its outcome or reverses side
effects. Its text and delivery
uncertainty stay visible, and formerly queued messages are not restarted. A busy or unanswered probe,
and shared native servers without a correlated recovery boundary, remain blocked. Claude Code 2.1.330 echoed prompt UUIDs in
two isolated turns with a local model stub; a version or turn without an echo remains unconfirmed.
This is at-most-once dispatch from Corral, not exactly-once execution.
The last explicitly selected model is shared server state in `corral.db`, not client storage: its
complete agent, profile, ACP entry, provider and model identity applies across every project and
client of the server and survives restarts. Selecting a model anywhere (a new task draft or an
existing conversation) records it immediately without requiring a message; opening, navigating,
sending, browsing, changing thinking alone, and automatic fallback or native resolution do not
change it. New task launch choice follows precedence: an existing draft or conversation choice, an
explicit project launch configuration, the last explicitly selected model, global configured
defaults, then native agent defaults. Existing drafts and conversations keep their own selections
when shared memory changes, and opening a new task from a conversation uses shared memory rather
than that conversation's model. An unavailable remembered selection is shown as unavailable and
may be replaced explicitly; temporary catalog or connection failures do not erase it. Composer
thinking labels distinguish an explicit or remembered level, a native default with a reliably known
effective level (`Default (level)`), an unknown effective default (`Default`), and an indeterminate
configuration (`Unknown`); unsupported controls are hidden.

A thinking level or variant is remembered per agent, profile, ACP entry, provider and model.
Explicit selections in a live chat are stored only after native confirmation: pi's read-back,
Claude's accepted set command, or OpenCode's accepted model/variant write. A catalog answer, a
refusal, a remembered or fallback value, an automatically reused selection, and a confirmation for
another choice never replace it. A new-task composer selection is a preference recorded immediately
and separate from the session state the launch later validates and applies. Explicitly selecting
Default replaces the model's remembered level or variant where the native capability allows it:
the task composer's pre-launch preference and OpenCode variants. Live pi and Claude expose no
confirmed native reset, so their live controls do not show a synthetic Default option. Rows
written before that provenance
existed stay as data but are not applied, so the queue and task records survive without an
unconfirmed value becoming a choice. A level or variant the live driver no longer offers stays
remembered without being applied or replaced, and a failed, partial or stale discovery is not
evidence that it was removed. While the live report does not offer it, the session state says so
and the server refuses to start a turn on that selection rather than delivering it on another
value. The choice is separate from the launch snapshot on purpose: the snapshot records how the
conversation was opened, while these rows record what its next turn should run. pi resumes without
the snapshot's model flags; otherwise the original launch choice can override the conversation's
subsequent choice. A selection without an explicit or remembered level sends no thinking command;
it does not claim that a native default is known or that an existing level was reset. Pi 1.5.2 and
1.6.0 reset to the configured native level when `set_model` runs, but the reported level rather
than an assumed cross-version reset remains the evidence for the running model.
Before starting a chat, an explicit level or variant is carried in the launch selection. pi and
Claude apply it through the live driver before the first prompt; a remembered level is restored
only when the new frontend reports that it is offered. OpenCode carries the choice on the
conversation and applies it immediately before the prompt. A session row and its selection precede
frontend startup so a fast initial prompt cannot outrun their durable records.
OpenCode's named variants are request overlays, not thinking levels: the contract exposes only their
names and the native `Default` (no overlay), never their headers or bodies. An explicit `Default` is
distinct from an untouched variant and from an unknown one. Because startup model snapshots can
precede asynchronous plugin loading, two equal snapshots are reported as partial rather than as
proof that a model disappeared.

Native agent behavior still decides what a single frontend can do. A chat driver never shares a
session with a TUI the user opened, and because pi does not lock its session file, Corral's own
writer claim (`ChatWriterClaim`) is what keeps a second writer from starting.

OpenCode shares one server among sessions of a Corral run. The first client starts it with that
launch's command, working directory and environment; subsequent clients join it. Sessions use
their own workspace for scoped API work, but the effects of each workspace's native OpenCode
configuration on the shared server have not been established. Changing profile or workspace
handling must account for this shared process. See
[`opencode-server.ts`](../apps/server/src/chat/opencode-server.ts) and
[`chat-driver.ts`](../apps/server/src/chat/chat-driver.ts).

An ambiguous OpenCode model-switch response means the prompt was not sent, but a late native write
may still change the session. An unexpected 2xx answer to the 204-only switch is that case, not a
refusal. Later chat dispatch is refused for that native server generation. The shared server's exit,
not frontend exit or a later read, ends that uncertainty. The 204 completion boundary is based on
the OpenCode 2.2.5 source, not a cross-version promise.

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
responses, logs or diagnostics. A configured `acpAgents` entry follows the same rule for its
executable and environment; a profile cannot name `acp`, because one entry is one launch choice.

Discovery may start native agents and load their plugins or extensions; a metadata-only probe is
not a sandbox and must not mutate a working session. Claude has no model-list command, so discovery
starts a separate SDK query with a never-yielding prompt, `persistSession: false`, no MCP and hooks
disabled, and reads `supportedModels()`. It sends no prompt and resumes no conversation, but native
settings, credentials and plugin loading can still have effects. An ACP agent's model source is a
bounded metadata session: Corral re-reads each offered model's dependent thought levels, keeps only
levels that model accepts, and closes the probe with `session/close` (or `session/delete` when that
is what the agent advertises). The last successful list is cached on disk per launch context.
An expired or disk-only list is selectable during a request-driven check, but a failed check
leaves a read-only fallback until success. A launch never waits on discovery: the live driver
confirms the requested choice before dispatch. Partial observations extend the last inventory;
only a complete result can remove entries. There is no bundled fallback. A client may keep the
last successful read in memory per connection and launch context so a reopened picker renders at
once; it still revalidates through the server and keeps visibility, favorites and the current
choice out of that copy.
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

OpenCode's native server has its own local boundary: OpenCode listens on loopback with its per-run
password. This does not isolate code running as the same OS user. See
[`opencode-server.ts`](../apps/server/src/chat/opencode-server.ts).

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
