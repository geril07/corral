# Corral

Keyboard-first workspace for running coding agents (structured chat primary, terminal agents supported as a minimal PTY mode): a long-lived Node server plus web, desktop and (later) mobile clients.

- Server, clients, protocol, agent sessions, data ownership or trust: read `docs/architecture.md` for boundaries and reasons.
- Product boundary: structured chat is the primary agent interface; terminal agents are a minimal PTY mode without feature parity, while task capabilities are shared (`docs/decisions/0004-chat-primary-and-task-boundaries.md`).
- Reference checkouts, never bases: `.refs/t3code` (visual, composition, chat, type) and `.refs/orca`
  (terminal, status, daemon). Gitignored; refresh with `git -C .refs/<name> pull`.
- Code organization, dependencies or test setup: read `docs/engineering.md`.
- Writing, reviewing or removing tests: read [Testing](docs/testing.md).
- Comments: `docs/engineering.md` § Comments. A comment carries a reason, trap, invariant,
  measurement or test requirement, never a restatement or a line range.

## Commands

`pnpm check` runs the UI kit guard, formatting checks, lint and type checks. `pnpm verify` runs `pnpm check`, then the Node (`pnpm test`), browser (`pnpm test:browser`) and Electron (`pnpm test:e2e`) suites in order.

## Verification

While editing, run the nearest relevant test. See [Testing](docs/engineering.md#testing) for per-file commands. Before handoff, choose one:

- **Docs only:** check formatting on the changed files.
- **Focused (default):** `pnpm check` plus the tests covering the change. Include the relevant browser or Electron spec for user-facing behavior.
- **Broad or uncertain:** run `pnpm verify` for changes to the protocol, layout, build or config shapes, changes spanning packages, or when you cannot identify the affected tests. Use it for shared-branch integration and releases too.

Two suites run separately from `verify`: add `pnpm test:perf` for changes that could affect large transcript rendering and `pnpm test:contracts` for changes to how Corral invokes or interprets installed CLIs.

In the PR, name the checks that ran, any failures, and which suites did not run and why.

## UI work

- A pattern that exists in T3 or OpenCode is taken from there (T3: structure, geometry, behaviour;
  OpenCode: visual language). A pattern that exists in neither is new work and is reviewed as such.
- Do not invent user-visible copy. No reference wording and no functional error means no sentence.
- Before changing UI, read `docs/ui-kit.md` for visual direction and kit boundaries.

## Pull requests

- Name branches `<type>/<slug>` (`fix/tilde-path`).
- Rebase onto `main` and use rebase-and-merge.

## Commits

Conventional Commits (`type(scope): summary`, scope = package or app), checked by the `commit-msg` hook; `pre-commit` formats and lints staged files. History is linear: work branches are rebased onto `main` and fast-forwarded, never merged.

## Gotchas

- All code runs as erasable TypeScript straight from source: relative imports end in `.ts`, no enums, namespaces or parameter properties.
- Inside a workspace, `vp fmt`/`vp lint`/`vp check` are Vite+ built-ins; `vpr <script>` runs the package.json script of the same name.
- The Electron entry (`apps/desktop/src/main.ts`) must not use top-level `await`: Playwright's Electron launcher hangs on it.
- Playwright sends keys over CDP, past Electron's native menu, so menu-related keyboard behavior cannot be tested end to end.
- `vite` is aliased to Vite+'s core in `pnpm-workspace.yaml`, so peer warnings about `vite` versions are expected. Keep the alias and the `vitest` pin in step with `vite-plus` when upgrading.
