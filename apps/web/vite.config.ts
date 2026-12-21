import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineConfig, type Plugin, type ProxyOptions } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import { createGitRepo, createGitRepoWithRemote } from "./test/git-repos.ts";
import { runGitIn } from "./test/run-git.ts";
import { removeDirectoryIn } from "./test/remove-directory.ts";
import { writeFilesIn } from "./test/write-files.ts";
import { writeConfigFile } from "./test/config-file.ts";
import { clearIssueCliCalls, issueCliCalls, issueCliPath } from "./test/issue-clis.ts";
import { writeRepoFile } from "./test/repo-files.ts";
import {
  agentLaunches,
  clearModelMemory,
  openCodeJournal,
  serverEnv,
} from "./test/server-agents.ts";
import { WeightedShardSequencer } from "./test/weighted-shard-sequencer.ts";

const DEV_PROXY_PATHS = ["/auth", "/rpc", "/terminals"] as const;

/** `ws(s)` endpoint URLs become `http(s)` origins because the proxy dials HTTP. */
function normalizeTarget(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const protocol =
    url.protocol === "ws:" ? "http:" : url.protocol === "wss:" ? "https:" : url.protocol;
  if (protocol !== "http:" && protocol !== "https:") return undefined;
  url.protocol = protocol;
  return url.origin;
}

function readEndpointTarget(stateDir: string): string | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(stateDir, "endpoint.json"), "utf8"));
    if (typeof value !== "object" || value === null || !("url" in value)) return undefined;
    return typeof value.url === "string" ? normalizeTarget(value.url) : undefined;
  } catch {
    return undefined;
  }
}

interface DynamicProxyOptions extends Omit<ProxyOptions, "target"> {
  /** Read per request; undefined until the server has published its endpoint. */
  readonly target: string | undefined;
}

/**
 * `pnpm dev` starts the server and Vite together, and the server's watch restart publishes a new
 * random port, so the endpoint is read per proxied request instead of once while loading config.
 */
function devProxy(): Record<string, ProxyOptions> | undefined {
  const configuredTarget = normalizeTarget(process.env["CORRAL_PROXY_TARGET"]);
  if (process.env["CORRAL_PROXY_TARGET"] !== undefined && configuredTarget === undefined) {
    throw new Error("CORRAL_PROXY_TARGET must be an http(s) or ws(s) URL");
  }
  const stateDir = process.env["CORRAL_STATE_DIR"];
  if (configuredTarget === undefined && stateDir === undefined) return undefined;
  const resolveTarget =
    configuredTarget === undefined ? () => readEndpointTarget(stateDir!) : () => configuredTarget;

  const entries = DEV_PROXY_PATHS.map((path) => {
    const options: DynamicProxyOptions = {
      get target(): string | undefined {
        return resolveTarget();
      },
      // Keeping the browser's Host lets the server's same-origin check accept proxied /auth
      // calls; changeOrigin would rewrite it to the server's random port.
      changeOrigin: false,
      ...(path === "/auth" ? {} : { ws: true }),
    };
    return [path, options] as const;
  });
  // exactOptionalPropertyTypes cannot express a target getter that yields undefined until the
  // endpoint appears; http-proxy treats that like an absent target and reports the request as
  // failed.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see the getter comment above
  return Object.fromEntries(entries) as Record<string, ProxyOptions>;
}

const proxy = devProxy();

/**
 * `pnpm dev` prints the page URL, but the web task picks its port when it starts, so the parent
 * cannot know it: Vite takes the next free port when 5173 belongs to another checkout. Publish the
 * bound URL where `scripts/dev.mjs` reads it. Only that script sets the variable, so tests and an
 * ad-hoc `vp dev` never write into a dev stack's state directory.
 */
function publishDevWebUrl(): Plugin | undefined {
  const file = process.env["CORRAL_WEB_URL_FILE"];
  if (file === undefined) return undefined;
  return {
    name: "corral:dev-web-url",
    apply: "serve",
    configureServer(server) {
      const publish = () => {
        const url = server.resolvedUrls?.local[0];
        if (url === undefined) return;
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ pid: process.pid, url }));
      };
      server.httpServer?.once("listening", publish);
      server.httpServer?.once("close", () => rmSync(file, { force: true }));
    },
  };
}

export default defineConfig({
  // Relative asset paths so Electron can load the build from a file:// URL.
  base: "./",
  ...(proxy === undefined ? {} : { server: { proxy } }),
  // The worker bundle is ES so the highlighters stay lazy chunks instead of one classic worker.
  worker: { format: "es" },
  // New primitive entry points must be prebundled to avoid a test reload splitting React.
  optimizeDeps: {
    include: [
      "react-dom/client",
      "@base-ui/react/autocomplete",
      "@base-ui/react/toast",
      "@base-ui/react/checkbox",
      "@base-ui/react/context-menu",
      "@base-ui/react/popover",
      "@base-ui/react/toolbar",
      "@pierre/diffs",
      "@pierre/diffs/react",
      "@pierre/diffs/worker",
      "@pierre/diffs/worker/worker.js",
    ],
  },
  plugins: [
    publishDevWebUrl(),
    tanstackRouter({
      target: "react",
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
      autoCodeSplitting: false,
    }),
    react({ compiler: true }),
    tailwindcss(),
  ],
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.tsx"],
    // The 10,000-item timing case runs alone in `vite.perf.config.ts`: shard load makes its
    // p95 budget unrepresentative, not the assertion.
    exclude: ["src/**/*.perf.browser.test.tsx"],
    setupFiles: ["./test/setup.ts"],
    globalSetup: ["test/real-server.ts"],
    // The files share one real server, and each test cleans up all of it afterwards.
    fileParallelism: false,
    retry: 0,
    sequence: { sequencer: WeightedShardSequencer },
    browser: {
      enabled: true,
      headless: true,
      // The desktop minimum (`docs/ui-kit.md`); a phone-sized iframe tests a layout
      // the app does not support and hides the ones it does.
      viewport: { width: 1024, height: 640 },
      provider: playwright(),
      commands: {
        createGitRepo,
        createGitRepoWithRemote,
        writeFilesIn,
        runGitIn,
        removeDirectoryIn,
        agentLaunches,
        openCodeJournal,
        serverEnv,
        clearModelMemory,
        writeRepoFile,
        writeConfig: writeConfigFile,
        issueCliCalls,
        clearIssueCliCalls,
        issueCliPath,
      },
      instances: [{ browser: "chromium" }],
    },
  },
});
