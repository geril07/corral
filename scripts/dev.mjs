#!/usr/bin/env node
// The checkout's dev stack, isolated from the installed app: state, data and config live in
// `.dev/`, so a development server cannot take the packaged app's single-instance lock, database
// or config file (`engineering.md`, **Boundaries**). `pnpm dev` and
// `pnpm dev:desktop` both come through here, so those three paths have one definition and do not
// depend on the shell having mise activated.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const repository = join(import.meta.dirname, "..");
const endpointPath = join(repository, ".dev", "state", "endpoint.json");
const webUrlPath = join(repository, ".dev", "state", "web-url.json");
const env = {
  ...process.env,
  CORRAL_STATE_DIR: join(repository, ".dev", "state"),
  CORRAL_DATA_DIR: join(repository, ".dev", "data"),
  CORRAL_CONFIG_DIR: join(repository, ".dev", "config"),
  CORRAL_WEB_URL_FILE: webUrlPath,
};

// An inherited ELECTRON_RUN_AS_NODE makes the Electron binary run as plain Node, so the desktop
// window and Playwright's Electron launcher both fail to start. The dev commands own their child
// environment, and no part of this stack wants the flag.
delete env.ELECTRON_RUN_AS_NODE;

// `--desktop` loads the running web dev server in Electron instead of starting the stack, so the
// page keeps its hot reload; the server endpoint still reaches it over the preload bridge.
const desktop = process.argv.includes("--desktop");
const webUrlOverride = env["CORRAL_WEB_URL"];
// Vite takes the next free port when 5173 is busy (another checkout's dev stack, say), so the
// parent cannot know the page URL up front: the web task publishes the URL it bound to. `--desktop`
// reads that file instead of starting the web task itself, and an explicit URL still wins.
const desktopWebUrl = webUrlOverride ?? (await publishedWebUrl())?.url ?? "http://localhost:5173";

// `--fake-agents` puts the fake CLIs first on the dev server's PATH, so `pnpm seed` can create a
// chat task without a login or a paid model call. Their tool directories stay inside `.dev/`, so
// nothing here can touch the developer's own `~/.codex` or `~/.claude`.
function withFakeAgents(base) {
  if (!process.argv.includes("--fake-agents")) return base;
  const root = join(repository, ".dev", "fake-agents");
  for (const dir of ["codex", "claude"]) mkdirSync(join(root, dir), { recursive: true });
  console.log("corral dev: fake agents on PATH (pi, opencode, codex, claude)\n");
  return {
    ...base,
    PATH: `${join(repository, "apps/server/test/fake-agents/bin")}:${base["PATH"] ?? ""}`,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    FAKE_AGENT_LOG: join(root, "launches.jsonl"),
  };
}

const [args, childEnv] = desktop
  ? [["run", "@corral/desktop#start"], withFakeAgents({ ...env, CORRAL_WEB_URL: desktopWebUrl })]
  : [
      // Not `-r`: it also selects this very script as `corral#dev`, which would run itself again.
      ["run", "--parallel", "--filter", "./apps/*", "dev"],
      withFakeAgents(env),
    ];

const child = spawn("vp", args, { cwd: repository, env: childEnv, stdio: "inherit" });
// A closed terminal or `tmux kill-session` sends SIGHUP to this process alone, so it is forwarded
// with the two Ctrl-C signals; otherwise the dev tasks outlive the window that started them.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 1));

if (!desktop) void announceBrowserUrl();

/**
 * Prints the page URL once the server publishes its endpoint and the web task publishes the port it
 * bound to, and again when either republishes after a `node --watch` restart. The window URL carries
 * no token; this link is the one place the dev page learns it (like pasting from `endpoint.json`,
 * without the copying).
 */
async function announceBrowserUrl() {
  let announcedToken;
  let announcedWebUrl;
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    void poll().finally(() => {
      busy = false;
    });
  }, 500).unref();

  async function poll() {
    const endpoint = await publishedEndpoint();
    const web = webUrlOverride === undefined ? await publishedWebUrl() : { url: webUrlOverride };
    if (endpoint === undefined || web === undefined) return;
    if (endpoint.accessToken === announcedToken && web.url === announcedWebUrl) return;
    announcedToken = endpoint.accessToken;
    announcedWebUrl = web.url;
    const url = new URL(web.url);
    url.searchParams.set("server", endpoint.url);
    url.hash = `/?accessToken=${endpoint.accessToken}`;
    console.log(`\ncorral dev: ${url}\n`);
    if (await servesApp(web.url)) return;
    console.log(
      `corral dev: nothing is serving the Corral app at ${web.url}; check the web task's output ` +
        "or set CORRAL_WEB_URL to the page it serves.\n",
    );
  }
}

/** A killed run leaves its file behind; only a live pid published a record worth reading. */
async function readPublished(path) {
  try {
    const published = JSON.parse(await readFile(path, "utf8"));
    if (typeof published?.pid !== "number") return undefined;
    process.kill(published.pid, 0);
    return published;
  } catch {
    return undefined;
  }
}

async function publishedEndpoint() {
  const endpoint = await readPublished(endpointPath);
  if (typeof endpoint?.url !== "string" || typeof endpoint.accessToken !== "string") {
    return undefined;
  }
  return endpoint;
}

async function publishedWebUrl() {
  const web = await readPublished(webUrlPath);
  return typeof web?.url === "string" ? web : undefined;
}

async function servesApp(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
    return response.ok && (await response.text()).includes("<title>Corral</title>");
  } catch {
    return false;
  }
}
