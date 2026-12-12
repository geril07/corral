import { createChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { ChatSessionState, ChatSwitchTarget } from "@corral/protocol/chat";
import type { AgentSettings } from "@corral/protocol/config";
import { useRef } from "react";
import { expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { Button } from "../../common/ui/index.ts";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { ChatChoiceDialog, type StagedProviderSwitch } from "./chat-choice-dialog.tsx";

const STAGED: ChatSwitchTarget = {
  kind: "opencode",
  profileId: null,
  profileRevision: null,
  model: { provider: "openai", id: "gpt-5" },
  level: null,
};

function stateWith(staged: ChatSwitchTarget | null): ChatSessionState {
  return {
    ...IDLE_CHAT,
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One", reasoningLevels: ["low", "high"] },
      { provider: "stub", id: "stub-2", name: "Stub Two", reasoningLevels: ["low", "high"] },
    ],
    modelsStatus: "ready",
    reasoning: "low",
    reasoningLevels: ["low", "high"],
    reasoningStatus: "ready",
    selection: null,
    ...(staged === null ? {} : { stagedSwitch: staged }),
  };
}

function sourced<T>(value: T) {
  return { value, source: "default" as const };
}

const AGENTS = Object.fromEntries(
  ["claude", "codex", "pi", "opencode", "antigravity", "acp", "shell"].map((kind) => [
    kind,
    { enabled: sourced(true), command: sourced(kind) },
  ]),
) as unknown as AgentSettings;

function fakeClient(
  catalogImpl?: (kind: string) => Promise<unknown>,
  connection = new Store<ConnectionState>({ status: "connected" }),
): CorralClient {
  const preferences = new Store<{ loaded: boolean; items: [] }>({ loaded: true, items: [] });
  const failure = new Store<undefined>(undefined);
  const catalog = vi.fn<(input: { scope: { kind: string } }) => Promise<unknown>>(
    async (input) =>
      catalogImpl?.(input.scope.kind) ?? {
        models: [],
        status: "ready" as const,
        fetchedAt: null,
        message: null,
      },
  );
  const thinking = vi.fn<() => Promise<{ level: null; variant: null }>>(async () => ({
    level: null,
    variant: null,
  }));
  return {
    config: new Store({ config: { agents: AGENTS }, profiles: [] }),
    tasks: new Store({ tasks: [] }),
    projects: new Store({ projects: [] }),
    connection: {
      state: connection,
      api: {
        server: {
          info: vi.fn<() => Promise<{ features: string[] }>>(async () => ({
            features: ["models.progress.v1"],
          })),
        },
        models: { catalog, thinking },
      },
    },
    modelPreferences: {
      subscribe: preferences.subscribe,
      getSnapshot: preferences.getSnapshot,
      failure: { subscribe: failure.subscribe, getSnapshot: failure.getSnapshot },
      retry: () => undefined,
      close: () => undefined,
    },
  } as unknown as CorralClient;
}

function Harness({
  client,
  named = false,
  onSetModel,
  onSetReasoning,
  onStageSwitch,
  onClose,
  staged,
  localStaged,
  chatDriverKinds,
}: {
  client: CorralClient;
  named?: boolean;
  staged: ChatSwitchTarget | null;
  localStaged?: ChatSwitchTarget | null | undefined;
  chatDriverKinds?: readonly string[] | undefined;
  onSetModel: () => Promise<void>;
  onSetReasoning: () => Promise<void>;
  onStageSwitch: (next: StagedProviderSwitch | null) => Promise<void>;
  onClose: () => void;
}) {
  const optimistic = localStaged === undefined ? staged : localStaged;
  const anchor = useRef<HTMLButtonElement>(null);
  const store = createChatStore(
    {
      state: client.connection.state,
      watch: async () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: "snapshot" as const,
            snapshot: {
              epoch: "test",
              sequence: 0,
              state: stateWith(staged),
              items: [],
              hasOlder: false,
              oldestSeq: null,
              subagents: [],
            },
          };
          await new Promise<void>(() => undefined);
        },
      }),
    },
    "choice-session",
    { watch: true },
  );
  return (
    <CorralClientProvider client={client}>
      <Button ref={anchor} type="button">
        open
      </Button>
      <ChatChoiceDialog
        store={store}
        kind="model"
        agent="pi"
        launch={{
          kind: "pi",
          model: "stub-1",
          provider: "stub",
          profile: named ? { id: "work", name: "Work", revision: "r1" } : null,
          env: [],
        }}
        profiles={[]}
        agents={AGENTS}
        stagedSwitch={
          optimistic === null
            ? null
            : { key: "native:opencode", label: "OpenCode", target: optimistic }
        }
        chatDriverKinds={chatDriverKinds as never}
        onStageSwitch={onStageSwitch}
        levelsSupported
        anchor={anchor}
        onSetModel={onSetModel}
        onSetReasoning={onSetReasoning}
        onClose={onClose}
      />
    </CorralClientProvider>
  );
}

test("reconnection drops warm inventory and negotiates catalog progress again", async () => {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const gate = Promise.withResolvers<void>();
  let blocked = false;
  const client = fakeClient(async (kind) => {
    if (blocked) await gate.promise;
    return {
      models: [{ provider: "stub", id: kind, name: `${kind} inventory`, variants: ["custom"] }],
      status: "ready",
      message: null,
      fetchedAt: 1,
    };
  }, connection);
  await render(
    <Harness
      client={client}
      staged={null}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Chat model" });
  for (const [label, kind] of [
    ["Claude", "claude"],
    ["OpenCode", "opencode"],
  ] as const) {
    await dialog.getByRole("radio", { name: label, exact: true }).click();
    await expect
      .element(dialog.getByRole("option", { name: new RegExp(`${kind} inventory`) }))
      .toBeVisible();
  }
  expect(client.connection.api.server.info).toHaveBeenCalledTimes(1);
  blocked = true;
  connection.set({ status: "disconnected", attempt: 1, startedAt: 1 });
  await expect.element(dialog).toMatchTextContent("Disconnected.");
  connection.set({ status: "connected" });
  await expect.element(dialog.getByText("Loading models…")).toBeVisible();
  // The previous connection's rows must not survive a reconnect.
  expect(dialog.getByRole("option", { name: /inventory/ }).elements()).toHaveLength(0);
  expect(client.connection.api.server.info).toHaveBeenCalledTimes(2);
  gate.resolve();
  await expect.element(dialog.getByRole("option", { name: /opencode inventory/ })).toBeVisible();
});

test("returning to a named running profile restores the driver while another check is pending", async () => {
  const final = Promise.withResolvers<unknown>();
  const read = vi.fn<(kind: string) => Promise<unknown>>(async (kind: string) => {
    if (kind !== "opencode") throw new Error("unexpected pre-launch read");
    if (read.mock.calls.length > 1) return final.promise;
    return {
      models: [{ provider: "open", id: "saved", name: "Saved model" }],
      status: "partial",
      checking: true,
      fetchedAt: 1,
      message: "Incomplete startup snapshot.",
    };
  });
  const stage = vi.fn<() => Promise<void>>(async () => undefined);
  await render(
    <Harness
      client={fakeClient(read)}
      named
      staged={null}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={stage}
      onClose={() => undefined}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Chat model" });
  const live = dialog.getByRole("option", { name: /Stub Two/ });
  await expect.element(live).toBeVisible();
  await dialog.getByRole("radio", { name: "OpenCode", exact: true }).click();
  await expect.element(dialog.getByRole("option", { name: /Saved model/ })).toBeVisible();
  await expect
    .element(dialog.getByRole("button", { name: "Refresh" }))
    .toHaveAttribute("aria-busy", "true");
  // An incomplete list is still usable, so the picker carries no status line for it.
  expect(dialog.getByRole("status").elements()).toHaveLength(0);
  await dialog.getByRole("radio", { name: /Work/ }).click();
  final.resolve({ models: [], status: "ready", message: null, fetchedAt: 2 });
  await expect.element(live).toBeVisible();
  // Returning to a running profile restores its driver rows without a pre-launch read.
  expect(read).toHaveBeenCalledWith("opencode");
  expect(read.mock.calls.filter(([kind]) => kind !== "opencode")).toHaveLength(0);
  expect(stage).not.toHaveBeenCalled();
});

test("a refused running-model write keeps the staged switch", async () => {
  const client = fakeClient();
  const onSetModel = vi.fn<() => Promise<void>>(async () => {
    throw new Error("the server refused this model");
  });
  const onStageSwitch = vi.fn<(next: StagedProviderSwitch | null) => Promise<void>>(
    async () => undefined,
  );
  const onClose = vi.fn<() => void>();
  await render(
    <Harness
      client={client}
      onSetModel={onSetModel}
      onSetReasoning={async () => undefined}
      onStageSwitch={onStageSwitch}
      onClose={onClose}
      staged={STAGED}
    />,
  );

  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  const model = dialog.getByRole("option", { name: /Stub Two/ });
  await expect.element(model).toBeVisible();
  await model.click();

  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("the server refused this model")).toBeVisible();
  expect(onSetModel).toHaveBeenCalledTimes(1);
  // The refused write must not have retired the staged target.
  expect(onStageSwitch).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

test("the current option closes when identical and reports a refusal in its own column", async () => {
  const client = fakeClient();
  const onSetModel = vi.fn<() => Promise<void>>(async () => undefined);
  const onSetReasoning = vi.fn<() => Promise<void>>(async () => {
    throw new Error("the server refused this level");
  });
  await render(
    <Harness
      client={client}
      onSetModel={onSetModel}
      onSetReasoning={onSetReasoning}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
      staged={null}
    />,
  );

  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  // Already selected: confirming it is a close, not another write.
  await dialog.getByRole("button", { name: /^low/ }).click();
  expect(onSetReasoning).not.toHaveBeenCalled();

  await page.getByRole("button", { name: /^high/ }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("the server refused this level");
  expect(onSetReasoning).toHaveBeenCalledTimes(1);
  expect(
    page
      .getByRole("dialog", { name: "Chat model" })
      .getByRole("group", { name: "Thinking levels" })
      .getByRole("alert"),
  ).toHaveTextContent("the server refused this level");
});

test("a late catalog reply never replaces the list of the instance now browsed", async () => {
  const pending: { resolve?: (value: unknown) => void } = {};
  const client = fakeClient((kind) => {
    if (kind === "antigravity") {
      return new Promise((resolve) => {
        pending.resolve = resolve;
      });
    }
    return Promise.resolve({
      models:
        kind === "opencode"
          ? [{ provider: "open", id: "open-one", name: "OpenCode One" }]
          : [{ provider: "pi", id: "pi-one", name: "Pi One" }],
      status: "ready" as const,
      fetchedAt: null,
      message: null,
    });
  });
  await render(
    <Harness
      client={client}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
      staged={STAGED}
    />,
  );

  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Antigravity", exact: true }).click();
  await dialog.getByRole("radio", { name: "OpenCode", exact: true }).click();
  await expect.element(dialog.getByRole("option", { name: /OpenCode One/ })).toBeVisible();
  pending.resolve?.({
    models: [{ provider: null, id: "ag-one", name: "Antigravity One" }],
    status: "ready",
    fetchedAt: null,
    message: null,
  });
  await expect
    .element(dialog.getByRole("option", { name: /Antigravity One/ }))
    .not.toBeInTheDocument();
  await expect.element(dialog.getByRole("option", { name: /OpenCode One/ })).toBeVisible();
});

test("an offline running-agent picker explains the disconnect in its strip", async () => {
  const client = fakeClient();
  await render(
    <Harness
      client={client}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
      staged={null}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  (client.connection.state as Store<ConnectionState>).set({
    status: "connecting",
    attempt: 1,
    startedAt: Date.now(),
  });
  await expect.element(dialog.getByText("Disconnected. Reconnect to load models.")).toBeVisible();
});

test("the existing-chat rail omits agents without a structured chat driver", async () => {
  const client = fakeClient();
  await render(
    <Harness
      client={client}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
      staged={null}
      chatDriverKinds={["pi", "opencode"]}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("radio", { name: "Pi", exact: true })).toBeVisible();
  expect(dialog.getByRole("radio", { name: "Codex", exact: true }).elements()).toHaveLength(0);
  expect(dialog.getByRole("radio", { name: "Claude", exact: true }).elements()).toHaveLength(0);
});

test("confirming the identical model row closes without a write", async () => {
  const client = fakeClient();
  const onSetModel = vi.fn<() => Promise<void>>(async () => undefined);
  const onClose = vi.fn<() => void>();
  await render(
    <Harness
      client={client}
      onSetModel={onSetModel}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={onClose}
      staged={null}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  await dialog.getByRole("option", { name: /Stub One/ }).click();
  expect(onSetModel).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("a candidate's option commits its model and level in one action", async () => {
  const client = fakeClient();
  const onSetModel = vi.fn<
    (
      model: { provider: string | null; id: string },
      level?: string,
      variant?: unknown,
    ) => Promise<void>
  >(async () => undefined);
  await render(
    <Harness
      client={client}
      onSetModel={onSetModel as never}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
      staged={null}
    />,
  );
  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  await dialog.getByRole("option", { name: /Stub Two/ }).hover();
  await dialog.getByRole("button", { name: "high", exact: true }).click();
  expect(onSetModel).toHaveBeenCalledTimes(1);
  expect(onSetModel.mock.calls[0]?.[0]).toEqual({ provider: "stub", id: "stub-2" });
  expect(onSetModel.mock.calls[0]?.[1]).toBe("high");
});

test("a newer optimistic target outranks an older server staged target", async () => {
  const optimistic: ChatSwitchTarget = {
    ...STAGED,
    model: { provider: "openai", id: "gpt-6" },
  };
  await render(
    <Harness
      client={fakeClient()}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={async () => undefined}
      onClose={() => undefined}
      staged={STAGED}
      localStaged={optimistic}
    />,
  );

  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog.getByRole("option", { name: /gpt-6/ })).toBeVisible();
  await expect.element(dialog.getByText("gpt-5")).not.toBeInTheDocument();
});

test("a stage call that misses its deadline drops the pick and reports the failure", async () => {
  const client = fakeClient((kind) =>
    Promise.resolve({
      models: kind === "opencode" ? [{ provider: "openai", id: "gpt-6", name: "GPT Six" }] : [],
      status: "ready" as const,
      fetchedAt: null,
      message: null,
    }),
  );
  const onClose = vi.fn<() => void>();
  await render(
    <Harness
      client={client}
      onSetModel={async () => undefined}
      onSetReasoning={async () => undefined}
      onStageSwitch={() =>
        new Promise<void>((_resolve, reject) => {
          setTimeout(() => reject(new Error("Staging the provider switch timed out.")), 20);
        })
      }
      onClose={onClose}
      staged={null}
    />,
  );

  const dialog = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "OpenCode", exact: true }).click();
  const model = dialog.getByRole("option", { name: /GPT Six/ });
  await expect.element(model).toBeVisible();
  await model.click();

  await expect
    .element(dialog.getByRole("alert"))
    .toHaveTextContent("Staging the provider switch timed out.");
  expect(onClose).not.toHaveBeenCalled();
});
