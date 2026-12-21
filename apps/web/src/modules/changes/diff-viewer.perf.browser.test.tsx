import type { CorralClient } from "@corral/client/corral-client";
import type { ChangeDiff, ChangeFile, Task, TaskChanges } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { DiffViewer } from "./diff-viewer.tsx";

const FILE_COUNT = 500;
const BIG_FILE_COUNT = 4;

function syntheticPatch(path: string, big: boolean): string {
  if (!big) {
    return [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,1 +1,2 @@",
      "-old",
      "+new",
      "+extra",
      "",
    ].join("\n");
  }
  const line = `+${"x".repeat(120)}\n`;
  const count = Math.ceil((512 * 1024 - 200) / line.length);
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${count} @@\n-old\n${line.repeat(count)}`;
}

/** 500 metadata files and four 512 KiB patches behind a controllable fake client. */
function createPerfClient(task: Task) {
  const files: ChangeFile[] = Array.from({ length: FILE_COUNT }, (_, index) => ({
    path: `src/file-${String(index).padStart(3, "0")}.ts`,
    oldPath: null,
    status: "M",
    additions: 2,
    deletions: 1,
    binary: false,
    partial: false,
    note: null,
  }));
  const snapshot: TaskChanges = {
    taskId: task.id,
    workspaceRevision: task.workspaceRevision,
    base: { commit: "abc123", label: "main", fallback: null },
    files,
    additions: FILE_COUNT * 2,
    deletions: FILE_COUNT,
    truncated: false,
    error: null,
  };

  let diffCalls = 0;
  let activeDiffs = 0;
  let maxInFlight = 0;
  let completedDiffs = 0;

  const state = { status: "connected" as const, attempt: 0, startedAt: 0 };
  const changesSnapshot = {
    loaded: true,
    failed: false,
    byTask: new Map([[task.id, snapshot]]),
  };
  const refs = {
    currentBranch: "main",
    defaultBase: "main",
    local: ["main", "feature"],
    remote: [],
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the perf fixture supplies only the client surface the diff viewer reads.
  const client = {
    connection: {
      state: {
        subscribe: () => () => undefined,
        getSnapshot: () => state,
      },
      api: {
        server: {
          info: async () => ({
            features: [
              "changes.compare.v1",
              "changes.refs.v1",
              "files.readText.v1",
              "files.search.v1",
            ],
          }),
        },
        files: {
          read: async () => {
            throw new Error("no media reads in the perf fixture");
          },
        },
      },
    },
    changes: {
      subscribe: () => () => undefined,
      getSnapshot: () => changesSnapshot,
      refresh: async () => snapshot,
      files: async () => snapshot,
      refs: async () => refs,
      diff: async (
        _taskId: string,
        path: string,
        _compare: unknown,
        _workspaceRevision: unknown,
      ): Promise<ChangeDiff> => {
        diffCalls += 1;
        activeDiffs += 1;
        maxInFlight = Math.max(maxInFlight, activeDiffs);
        await new Promise((resolve) => setTimeout(resolve, 20));
        activeDiffs -= 1;
        completedDiffs += 1;
        const index = Number(path.slice("src/file-".length, -3));
        return {
          path,
          text: syntheticPatch(path, index < BIG_FILE_COUNT),
          binary: false,
          size: 512 * 1024,
          truncated: false,
          note: null,
        };
      },
    },
  } as unknown as CorralClient;

  return {
    client,
    stats: () => ({ diffCalls, maxInFlight, completedDiffs }),
  };
}

function frame(): Promise<number> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve(performance.now()));
  });
}

test(
  "500 metadata files stay collapsed, virtualized, concurrency-bounded and responsive",
  { timeout: 120_000 },
  async () => {
    const task: Task = {
      id: "perf-task",
      projectId: "perf-project",
      title: "Perf diff",
      titleSource: "seed",
      prompt: null,
      primarySessionId: null,
      branch: "main",
      workspacePath: "/tmp/corral-perf",
      workspaceRevision: 1,
      ownsWorktree: false,
      state: "active",
      seenAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      createdAt: 0,
    };
    const { client, stats } = createPerfClient(task);
    const screen = await render(
      <ToastProvider>
        <TooltipProvider>
          <div className="relative h-screen w-full">
            <DiffViewer
              client={client}
              task={task}
              openLocation="beside"
              onOpenFile={() => undefined}
              onOpenEditor={() => undefined}
            />
          </div>
        </TooltipProvider>
      </ToastProvider>,
    );

    try {
      await expect.element(page.getByRole("button", { name: "src/file-000.ts" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Expand all files" })).toBeVisible();
      // Auto-collapsed: headers render immediately with no patch RPCs issued.
      expect(stats().diffCalls).toBe(0);
      const collapsedMounted = document.querySelectorAll("diffs-container").length;
      expect(collapsedMounted).toBeLessThan(60);

      await userEvent.click(page.getByRole("button", { name: "Expand all files" }));
      await expect
        .poll(() => stats().completedDiffs, { timeout: 15_000 })
        .toBeGreaterThanOrEqual(1);
      const expanded = stats();
      expect(expanded.maxInFlight).toBeLessThanOrEqual(4);
      expect(expanded.diffCalls).toBeLessThan(FILE_COUNT);
      expect(document.querySelectorAll("diffs-container").length).toBeLessThan(80);

      const scroller = document.querySelector<HTMLElement>(".diff-code-view-surface");
      if (scroller === null) throw new Error("the code view scroll surface is missing");
      const scrollSamples: number[] = [];
      for (let index = 0; index < 20; index += 1) {
        const start = performance.now();
        scroller.scrollTop = ((scroller.scrollHeight - scroller.clientHeight) * index) / 19;
        scroller.dispatchEvent(new Event("scroll"));
        // oxlint-disable-next-line eslint/no-await-in-loop -- one measured frame at a time.
        await frame();
        scrollSamples.push(performance.now() - start);
      }
      scrollSamples.sort((left, right) => left - right);
      const scrollP95 = scrollSamples[Math.ceil(scrollSamples.length * 0.95) - 1] ?? 0;
      expect(scrollP95).toBeLessThan(100);

      const inputSamples: number[] = [];
      for (let index = 0; index < 10; index += 1) {
        const start = performance.now();
        const radio = page
          .getByRole("radio", {
            name: index % 2 === 0 ? "Split diff view" : "Stacked diff view",
          })
          .element();
        radio.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        // oxlint-disable-next-line eslint/no-await-in-loop -- one measured update at a time.
        await frame();
        inputSamples.push(performance.now() - start);
      }
      inputSamples.sort((left, right) => left - right);
      const inputP95 = inputSamples[Math.ceil(inputSamples.length * 0.95) - 1] ?? 0;
      console.log(
        JSON.stringify({
          files: FILE_COUNT,
          collapsedMounted,
          diffCalls: stats().diffCalls,
          maxInFlight: stats().maxInFlight,
          scrollP95,
          inputP95,
        }),
      );
      expect(inputP95).toBeLessThan(200);
      expect(stats().maxInFlight).toBeLessThanOrEqual(4);
    } finally {
      await screen.unmount();
    }
  },
);
