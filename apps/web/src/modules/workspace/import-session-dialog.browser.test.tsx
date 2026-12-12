import type { CorralClient } from "@corral/client/corral-client";
import {
  defaultClientConfig,
  type AgentAvailability,
  type ClientConfig,
} from "@corral/protocol/config";
import type { ImportCandidate, ImportCandidatesOutput, Project } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { Button } from "../../common/ui/index.ts";
import { ImportSessionDialog } from "./import-session-dialog.tsx";

const project: Project = {
  id: "p1",
  name: "corral",
  path: "/work/corral",
  defaultBaseBranch: "main",
  pinnedAt: null,
};
const config: ClientConfig = defaultClientConfig("/tmp/corral");
const availability: AgentAvailability[] = (
  ["claude", "opencode", "pi", "antigravity", "codex", "acp"] as const
).map((kind) => ({ kind, found: true, chatDriver: kind !== "codex" }));

const dialog = () => page.getByRole("dialog", { name: "Import session" });
const search = () => dialog().getByRole("searchbox", { name: "Search conversations" });
const option = (name: RegExp) => dialog().getByRole("option", { name });

function candidate(
  id: string,
  title: string,
  overrides: Partial<ImportCandidate> = {},
): ImportCandidate {
  return {
    candidateKey: `key-${id}`,
    agentSessionId: id,
    title,
    launchCwd: project.path,
    workspacePath: project.path,
    branch: "main",
    updatedAt: Date.now(),
    view: "chat",
    availability: { status: "available" },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stub(
  list: (input: {
    source: { kind: string };
    cursor?: string;
    query?: string;
  }) => Promise<ImportCandidatesOutput>,
  importSession: (input: unknown) => Promise<unknown> = async () => ({
    status: "created",
    task: { id: "t1" },
    session: { id: "s1" },
  }),
) {
  const importCandidates = vi.fn<typeof list>(list);
  const importSessionCall = vi.fn<typeof importSession>(importSession);
  const client = {
    connection: {
      api: {
        sessions: { importCandidates },
        tasks: { importSession: importSessionCall },
      },
    },
  } as unknown as CorralClient;
  return { client, importCandidates, importSession: importSessionCall };
}

function props(client: CorralClient, onClose = vi.fn<() => void>()) {
  return {
    client,
    projects: [project],
    projectId: project.id,
    config,
    profiles: [],
    agents: config.agents,
    agentAvailability: availability,
    chatDrivers: ["claude", "opencode", "pi", "antigravity", "acp"] as const,
    onAddProject: vi.fn<() => void>(),
    onOpenTask: vi.fn<(id: string) => void>(),
    onImported: vi.fn<(taskId: string, sessionId: string) => void>(),
    onClose,
  };
}

test("a late response from the previous source cannot replace the selected source", async () => {
  const late = deferred<ImportCandidatesOutput>();
  const { client, importCandidates } = stub((input) =>
    input.source.kind === "claude"
      ? late.promise
      : Promise.resolve({
          candidates: [candidate("pi-1", "Pi chat")],
          nextCursor: null,
          truncated: false,
        }),
  );
  await render(<ImportSessionDialog {...props(client)} />);
  await expect.element(search()).toHaveFocus();
  await dialog().getByRole("radio", { name: "Pi · pi" }).click();
  await expect.element(option(/Pi chat/)).toBeVisible();
  late.resolve({
    candidates: [candidate("claude-1", "Late Claude chat")],
    nextCursor: null,
    truncated: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await expect.element(option(/Late Claude chat/)).not.toBeInTheDocument();
  expect(importCandidates).toHaveBeenCalled();
});

test("an empty source and an unreadable store are different states, and Retry retries", async () => {
  let fail = true;
  const { client } = stub(async () => {
    if (fail) {
      throw Object.assign(new Error("IMPORT_SOURCE_READ_FAILED"), {
        defined: true,
        code: "IMPORT_SOURCE_READ_FAILED",
        data: { kind: "claude", message: "The Claude store could not be read." },
      });
    }
    return { candidates: [], nextCursor: null, truncated: false };
  });
  await render(<ImportSessionDialog {...props(client)} />);
  await expect.element(dialog().getByText("The Claude store could not be read.")).toBeVisible();
  await expect.element(dialog().getByRole("button", { name: "Retry" })).toBeVisible();
  fail = false;
  await dialog().getByRole("button", { name: "Retry" }).click();
  await expect.element(dialog().getByText("No conversations found in this source.")).toBeVisible();
});

test("a worktree conflict is one row action that opens the owner task", async () => {
  const onOpenTask = vi.fn<(id: string) => void>();
  const onClose = vi.fn<() => void>();
  const { client } = stub(async () => ({
    candidates: [
      candidate("in-use", "Other conversation", {
        availability: { status: "worktree-in-use", taskId: "owner", taskTitle: "Owner task" },
      }),
    ],
    nextCursor: null,
    truncated: false,
  }));
  await render(<ImportSessionDialog {...{ ...props(client, onClose), onOpenTask }} />);
  await expect.element(option(/Other conversation/)).toMatchTextContent(/Worktree in use/);
  await option(/Other conversation/).click();
  expect(onOpenTask).toHaveBeenCalledExactlyOnceWith("owner");
  expect(onClose).toHaveBeenCalledOnce();
});

test("importing shows progress on the row and a second click does not submit twice", async () => {
  const gate = deferred<unknown>();
  const onImported = vi.fn<(taskId: string, sessionId: string) => void>();
  const onClose = vi.fn<() => void>();
  const { client, importSession } = stub(
    async () => ({
      candidates: [candidate("one", "Import me")],
      nextCursor: null,
      truncated: false,
    }),
    () => gate.promise,
  );
  await render(<ImportSessionDialog {...{ ...props(client, onClose), onImported }} />);
  await expect.element(option(/Import me/)).toBeVisible();
  await option(/Import me/).click();
  await option(/Import me/).click();
  expect(importSession).toHaveBeenCalledOnce();
  await expect.element(option(/Import me/)).toMatchTextContent(/Importing…/);
  gate.resolve({ status: "created", task: { id: "t1" }, session: { id: "s1" } });
  await vi.waitFor(() => expect(onImported).toHaveBeenCalledExactlyOnceWith("t1", "s1"));
  expect(onClose).toHaveBeenCalledOnce();
});

test("a Codex source is marked Terminal before selection", async () => {
  const { client } = stub(async () => ({
    candidates: [candidate("codex-1", "Codex terminal", { view: "terminal" })],
    nextCursor: null,
    truncated: false,
  }));
  await render(<ImportSessionDialog {...props(client)} />);
  await dialog().getByRole("radio", { name: "Codex · codex" }).click();
  await expect.element(dialog().getByText("Terminal", { exact: true })).toBeVisible();
  await expect.element(option(/Codex terminal/)).toMatchTextContent(/Terminal/);
});

test("Escape closes back to the opener", async () => {
  const { client } = stub(async () => ({
    candidates: [],
    nextCursor: null,
    truncated: false,
  }));
  const openerScreen = await render(
    <Button type="button" aria-label="Import opener">
      Open
    </Button>,
  );
  const opener = page.getByRole("button", { name: "Import opener" }).element();
  opener.focus();
  const onClose = vi.fn<() => void>();
  const screen = await render(<ImportSessionDialog {...props(client, onClose)} />);
  await expect.element(search()).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  await screen.unmount();
  await openerScreen.unmount();
});

test("the rail is one roving tab stop and arrows move within it", async () => {
  const { client } = stub(async () => ({
    candidates: [],
    nextCursor: null,
    truncated: false,
  }));
  await render(<ImportSessionDialog {...props(client)} />);
  const radios = dialog()
    .getByRole("radio")
    .elements()
    .filter((element): element is HTMLElement => element instanceof HTMLElement);
  expect(radios.filter((radio) => radio.tabIndex === 0)).toHaveLength(1);
  radios[0]!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(dialog().getByRole("radio", { name: "Claude · claude" })).not.toHaveFocus();
  expect(document.activeElement?.getAttribute("role")).toBe("radio");
});
