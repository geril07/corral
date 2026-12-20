import type { CorralClient } from "@corral/client/corral-client";
import {
  defaultClientConfig,
  type AgentAvailability,
  type ClientConfig,
  type LaunchProfile,
} from "@corral/protocol/config";
import type { ImportCandidate, ImportCandidatesOutput, Project } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { Button } from "../../common/ui/index.ts";
import { act, useState } from "react";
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
  ["claude", "opencode", "pi", "antigravity", "acp"] as const
).map((kind) => ({ kind, found: true, chatDriver: true }));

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

function props(client: CorralClient, onClose: () => void = vi.fn<() => void>()) {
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
    opener: null as HTMLElement | null,
  };
}

test("the configured project default follows a project switch until a source is picked", async () => {
  const projectA: Project = { ...project, id: "pa", name: "Project A", path: "/work/a" };
  const projectB: Project = { ...project, id: "pb", name: "Project B", path: "/work/b" };
  const base = defaultClientConfig("/tmp/corral");
  const configured: ClientConfig = {
    ...base,
    projects: {
      [projectA.path]: { ...base.tasks, agent: { value: "claude", source: "global" } },
      [projectB.path]: { ...base.tasks, agent: { value: "pi", source: "global" } },
    },
  };
  const work: LaunchProfile = {
    id: "work",
    name: "work",
    agent: "claude",
    model: null,
    provider: null,
    env: [],
    revision: "1",
  };
  const { client } = stub(async () => ({ candidates: [], nextCursor: null, truncated: false }));
  await render(
    <ImportSessionDialog
      {...props(client)}
      projects={[projectA, projectB]}
      projectId={projectA.id}
      config={configured}
      profiles={[work]}
      agents={configured.agents}
    />,
  );
  const sourceRadio = (name: string) => dialog().getByRole("radio", { name });
  await expect.element(sourceRadio("Claude · Claude")).toHaveAttribute("aria-checked", "true");

  await page.getByRole("combobox", { name: "Import project" }).click();
  await page.getByRole("option", { name: "Project B" }).click();
  await expect.element(sourceRadio("Pi · Pi")).toHaveAttribute("aria-checked", "true");

  await sourceRadio("Claude · work").click();
  await page.getByRole("combobox", { name: "Import project" }).click();
  await page.getByRole("option", { name: "Project A" }).click();
  await expect.element(sourceRadio("Claude · work")).toHaveAttribute("aria-checked", "true");
});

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
  await dialog().getByRole("radio", { name: "Pi · Pi" }).click();
  await expect.element(option(/Pi chat/)).toBeVisible();
  // Resolve inside act so the dialog processes the late answer before the assertion runs.
  await act(async () => {
    late.resolve({
      candidates: [candidate("claude-1", "Late Claude chat")],
      nextCursor: null,
      truncated: false,
    });
  });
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

test("the rail offers no source whose agent has no structured chat driver", async () => {
  const { client } = stub(async () => ({
    candidates: [],
    nextCursor: null,
    truncated: false,
  }));
  const noDriver = availability.map((entry): AgentAvailability =>
    entry.kind === "antigravity"
      ? { kind: entry.kind, found: entry.found, chatDriver: false }
      : entry,
  );
  await render(<ImportSessionDialog {...{ ...props(client), agentAvailability: noDriver }} />);
  await expect
    .element(dialog().getByRole("radio", { name: /Antigravity/ }))
    .not.toBeInTheDocument();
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
  const openerElement = page.getByRole("button", { name: "Import opener" }).element();
  if (!(openerElement instanceof HTMLElement)) throw new Error("opener is not an HTMLElement");
  const opener = openerElement;
  opener.focus();
  const onClose = vi.fn<() => void>();
  const dialogProps = { ...props(client, onClose), opener };
  const screen = await render(<ImportSessionDialog {...dialogProps} />);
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
  // Down moves the roving stop to the next source, not merely away from the first.
  await expect.element(dialog().getByRole("radio", { name: "Pi · Pi" })).toHaveFocus();
});

test("result rows are one roving tab stop and arrows move focus inside the list", async () => {
  const { client } = stub(async () => ({
    candidates: [candidate("one", "First row"), candidate("two", "Second row")],
    nextCursor: null,
    truncated: false,
  }));
  await render(<ImportSessionDialog {...props(client)} />);
  await expect.element(option(/First row/)).toBeVisible();
  const rows = dialog()
    .getByRole("option")
    .elements()
    .filter((element): element is HTMLElement => element instanceof HTMLElement);
  expect(rows.filter((row) => row.tabIndex === 0)).toHaveLength(1);
  rows[0]!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(option(/Second row/)).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(option(/First row/)).toHaveFocus();
});

test("a failed stale import refreshes the vanished candidate", async () => {
  let calls = 0;
  const { client } = stub(
    async () => {
      calls += 1;
      return {
        candidates: [
          candidate("one", calls === 1 ? "Vanished row" : "Refreshed row", {
            candidateKey: `key-one-${calls}`,
          }),
        ],
        nextCursor: null,
        truncated: false,
      };
    },
    async () => {
      throw Object.assign(new Error("IMPORT_CANDIDATE_STALE"), {
        defined: true,
        code: "IMPORT_CANDIDATE_STALE",
        data: { message: "This candidate expired; search again." },
      });
    },
  );
  await render(<ImportSessionDialog {...props(client)} />);
  await expect.element(option(/Vanished row/)).toBeVisible();
  await option(/Vanished row/).click();
  await expect.element(option(/Refreshed row/)).toBeVisible();
  await expect.element(option(/Refreshed row/)).toMatchTextContent(/candidate expired/);
  expect(calls).toBeGreaterThanOrEqual(2);
});

test("a busy row is non-actionable, and an import-time busy refusal keeps its sentence", async () => {
  let reject = false;
  const { client, importSession } = stub(
    async () => ({
      candidates: [
        candidate("busy", "Busy row", { availability: { status: "busy" } }),
        candidate("live", "Live row"),
      ],
      nextCursor: null,
      truncated: false,
    }),
    async (input: unknown) => {
      const key = (input as { candidateKey: string }).candidateKey;
      if (key === "key-live" && reject) {
        throw Object.assign(new Error("IMPORT_SOURCE_BUSY"), {
          defined: true,
          code: "IMPORT_SOURCE_BUSY",
          data: { kind: "opencode" },
        });
      }
      return { status: "created", task: { id: "t1" }, session: { id: "s1" } };
    },
  );
  await render(<ImportSessionDialog {...props(client)} />);
  const busy = option(/Busy row/);
  await expect.element(busy).toHaveAttribute("aria-disabled", "true");
  await busy.hover();
  await expect
    .element(page.getByRole("tooltip"))
    .toMatchTextContent(/conversation is still running/);
  busy.element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  expect(importSession).not.toHaveBeenCalled();
  reject = true;
  await option(/Live row/).click();
  await expect.element(option(/Live row/)).toMatchTextContent(/still running/);
});

test("successful import leaves focus for the destination instead of the opener", async () => {
  const { client } = stub(async () => ({
    candidates: [candidate("one", "Import me")],
    nextCursor: null,
    truncated: false,
  }));
  const opener = document.createElement("button");
  opener.textContent = "Opener";
  document.body.append(opener);
  const target = document.createElement("button");
  target.id = "focus-target";
  target.textContent = "Composer";
  document.body.append(target);
  const Host = () => {
    const [open, setOpen] = useState(true);
    return open ? (
      <ImportSessionDialog
        {...props(client, () => setOpen(false))}
        opener={opener}
        onImported={() => document.getElementById("focus-target")?.focus()}
      />
    ) : null;
  };
  const screen = await render(<Host />);
  await expect.element(option(/Import me/)).toBeVisible();
  await option(/Import me/).click();
  await vi.waitFor(() => expect(document.activeElement).toBe(target));
  await screen.unmount();
  target.remove();
  opener.remove();
});

test("Enter while a source change is loading submits nothing", async () => {
  const pi = deferred<ImportCandidatesOutput>();
  const { client, importSession } = stub((input) =>
    input.source.kind === "claude"
      ? Promise.resolve({
          candidates: [candidate("old", "Old row")],
          nextCursor: null,
          truncated: false,
        })
      : pi.promise,
  );
  await render(<ImportSessionDialog {...props(client)} />);
  await expect.element(option(/Old row/)).toBeVisible();
  await dialog().getByRole("radio", { name: "Pi · Pi" }).click();
  await userEvent.keyboard("{Enter}");
  expect(importSession).not.toHaveBeenCalled();
  pi.resolve({ candidates: [candidate("new", "New row")], nextCursor: null, truncated: false });
  await expect.element(option(/New row/)).toBeVisible();
});
