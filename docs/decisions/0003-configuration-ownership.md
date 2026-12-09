# Own configuration per server and per device

**Status:** Accepted. Recorded on 2026-12-08.

## Context

One Corral server can have several clients: Electron, a desktop browser and, later, a mobile
client. The previous single `config.toml` left the ownership boundary implicit. It was hand-edited
and treated as read-only, mixed launch configuration with inline literal secrets, and carried
keybinding action IDs and browser-reserved checks on the server. As a result the UI could not edit
it without losing comments, a file copied to another machine could contain credentials, and every
keymap change required a wire bump even though the server never executes a chord.

## Decision

Configuration has two ownership poles, never merged. The per-server pole belongs to one autonomous
host and is shared by every client of that server, with no background replication to another server.
The per-device pole stays in the client: device-global appearance and chrome layout, server-scoped
task layout and drafts, and the tab-scoped connection access token. This follows the split T3 Code
uses for its environments; it avoids a cross-server sync path that no current feature needs.

Server configuration is sparse, pretty JSON: `<configDir>/settings.json` and
`<configDir>/models.json` replace `config.toml` and `models.toml`, with camelCase keys matching the
protocol schema. An omitted field means its built-in default, and an update merges the raw document
so unknown sections and layered project overrides survive. JSON is writable from the UI without a
comment-preserving parser; `smol-toml` cannot preserve comments on rewrite, so it is removed. Writes
are atomic (`0600`) and guarded by a content-hash revision, while an external hand edit is watched
and pushed to clients.

Secret material has its own host-local store at `<dataDir>/secrets/<name>.bin` (directory `0700`,
file `0600`, atomic writes). `settings.json` holds only `fromEnv` and `secretRef` names, never
values. Both are resolved fresh at launch and restart, so a rotated variable or secret applies
without editing configuration, and values never reach SQLite, RPC replies, logs or diagnostics.
`secretRef` is checked for name syntax only: a dotfiles copy stays parseable on a host that has not
stored that secret, and the missing secret becomes a launch error rather than a config error.

`keys` crosses the wire as raw `prefix`, `bindings` and `direct` strings. The client owns
`ActionId` and `DirectActionId`, the defaults, chord parsing, conflict resolution and browser-owned
warnings. A warning is emitted only for a desktop browser; Electron disables its native menu and a
touch device has no desktop shortcuts, so neither warns. Unknown actions and malformed chords become
`ConfigProblem`s instead of throwing. The server checks only the file's JSON structure. This is the
final keybinding-related wire break.

## Consequences

The server remains the only writer of its own configuration: clients send `config.update` with the
revision they read, and secret RPCs carry values in but return names only. A configuration file
copied between hosts is safe and portable, but its secret references must be satisfied on each host;
deleting a secret never edits `settings.json`.

The same keymap now behaves differently by host: silent in Electron, warning in a desktop browser
for chords such as `ctrl+w`. Clients without a loaded configuration still fall back to the built-in
defaults, so a malformed file cannot leave a client without a keymap.

[Config parsing tests](../../apps/server/src/config/config-file.test.ts) and
[update tests](../../apps/server/src/config/config-update.test.ts) cover sparse JSON, layered
project overrides, revisions and the corrupt-file guard.
[Keymap tests](../../packages/client/src/resolve-keymap.test.ts) cover unknown actions, malformed
chords, conflicts and the host rule.
[Secret store tests](../../apps/server/src/secrets/secret-store.test.ts) and
[launch environment tests](../../apps/server/src/agents/launch-env.test.ts) cover permissions,
names and fresh resolution.
The [Electron keymap spec](../../apps/desktop/e2e/keymap.spec.ts) checks that a browser-reserved
chord stays bound without a warning.
