# Corral

Corral is a keyboard-first workspace for coding agents. Structured chat is the primary interface;
you can also run agents in terminals. A long-lived server owns the work, and browser and desktop
clients attach to it.

For development, install the pinned tools and dependencies, then start the local stack:

```sh
mise install
pnpm install
pnpm dev
```

Open the browser URL printed by `pnpm dev`, or run `pnpm dev:desktop` in another terminal to open
the same stack in Electron. Development data and configuration live in this checkout's `.dev/`.

For sample tasks without an agent login, start a fresh stack with `pnpm dev --fake-agents`
instead of `pnpm dev`. Once the server is ready, run `pnpm seed` in another terminal to create
a project with a chat, a shell and a settled task.

Start with [AGENTS.md](AGENTS.md) for verification and change rules. See
[Architecture](docs/architecture.md) and [Engineering](docs/engineering.md) for design decisions
and implementation guidance.
