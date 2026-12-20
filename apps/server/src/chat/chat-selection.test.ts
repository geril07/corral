import type { ChatModelRef, ChatModelSelection, ChatSessionState } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import { MemoryChatChoices } from "./chat-choices.ts";
import type { ChatDriver } from "./chat-driver.ts";
import { ChatChoiceChangedError, ChatModelLevelError } from "./chat-errors.ts";
import { ChatSelectionManager, type SelectionSessionContext } from "./chat-selection.ts";
import { ChatTimeline } from "./timeline.ts";

function fakeDriver(
  initial: Partial<ChatSessionState>,
  overrides: {
    setModel?: (model: ChatModelRef) => Promise<void>;
    setReasoning?: (level: string) => Promise<void>;
  } = {},
): ChatDriver {
  const timeline = new ChatTimeline();
  timeline.setState(initial);
  return {
    sessionId: "s1",
    timeline,
    get state() {
      return timeline.state;
    },
    closed: false,
    start: () => undefined,
    stop: async () => undefined,
    send: () => ({ id: "m1", outcome: Promise.resolve(null) }),
    abort: async () => undefined,
    respond: () => undefined,
    setModel: async (model) => {
      if (overrides.setModel) await overrides.setModel(model);
      else timeline.setState({ model: { provider: model.provider, id: model.id, name: model.id } });
    },
    setReasoning: async (level) => {
      if (overrides.setReasoning) await overrides.setReasoning(level);
      else timeline.setState({ reasoning: level });
    },
  };
}

function makeContext(
  driver: ChatDriver,
  overrides: Partial<SelectionSessionContext> = {},
): SelectionSessionContext {
  return {
    driver,
    sessionId: "s1",
    scope: { kind: "pi", profileId: null },
    selection: null,
    selectionIssue: null,
    failedSelection: null,
    resumed: false,
    initialModel: null,
    initialProvider: null,
    server: undefined,
    publish: () => undefined,
    isBlocked: () => false,
    ...overrides,
  };
}

test("pending memory is written only on native confirmation and never overwrites a newer epoch", () => {
  const choices = new MemoryChatChoices();
  const manager = new ChatSelectionManager(choices);
  const scope = { kind: "pi" as const, profileId: null };
  const model: ChatModelRef = { provider: "anthropic", id: "claude-sonnet" };
  const selection: ChatModelSelection = { model, level: "high" };

  manager.initializeSelection("s1", scope, selection, true);
  expect(manager.rememberedLevel(scope, model)).toBeNull();

  // Another session confirms a newer level first; s1's stale confirmation must not overwrite it.
  manager.rememberLevel(scope, model, "medium");
  manager.confirmMemory("s1", selection);
  expect(manager.rememberedLevel(scope, model)).toBe("medium");

  // A fresh pending memory without an intervening epoch write is confirmed normally.
  manager.initializeSelection("s2", scope, selection, true);
  manager.confirmMemory("s2", selection);
  expect(manager.rememberedLevel(scope, model)).toBe("high");
});

test("levelOffer distinguishes offered and explicitly removed levels", () => {
  const manager = new ChatSelectionManager(new MemoryChatChoices());
  const model: ChatModelRef = { provider: "anthropic", id: "claude-sonnet" };
  const driver = fakeDriver({
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    reasoningLevels: ["low", "high"],
  });

  expect(manager.levelOffer(driver, model, "high")).toBe("offered");
  expect(manager.levelOffer(driver, model, "max")).toBe("removed");

  // Loading or errored reports never speculatively refuse a level before the CLI answers.
  driver.timeline.setState({ reasoningStatus: "loading" });
  expect(manager.levelOffer(driver, model, "high")).toBe("offered");

  driver.timeline.setState({ reasoningStatus: "error" });
  expect(manager.levelOffer(driver, model, "max")).toBe("offered");
});

test("applySelection throws ChatModelLevelError when a model switch succeeds but the level is refused", async () => {
  const manager = new ChatSelectionManager(new MemoryChatChoices());
  const target: ChatModelRef = { provider: "anthropic", id: "claude-opus" };
  const driver = fakeDriver(
    {
      model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
      reasoningLevels: ["low", "high"],
    },
    {
      setReasoning: async () => {
        throw new Error("level refused");
      },
    },
  );
  const selection: ChatModelSelection = { model: target, level: "high" };
  const context = makeContext(driver, { selection });

  await expect(manager.applySelection(context, selection, { strict: true })).rejects.toBeInstanceOf(
    ChatModelLevelError,
  );
  expect(context.selectionIssue).toEqual({ level: "high", reason: "unavailable" });
  expect(driver.state.modelSelectionPending).toBe(false);
});

test("applySelection skips an unavailable level in non-strict mode without calling setReasoning", async () => {
  const manager = new ChatSelectionManager(new MemoryChatChoices());
  const model: ChatModelRef = { provider: "anthropic", id: "claude-sonnet" };
  let setReasoningCalls = 0;
  const driver = fakeDriver(
    {
      model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
      reasoningLevels: ["low"],
    },
    {
      setReasoning: async () => {
        setReasoningCalls++;
      },
    },
  );
  const selection: ChatModelSelection = { model, level: "high" };
  const context = makeContext(driver, { selection });

  const issue = await manager.applySelection(context, selection, { strict: false });
  expect(issue).toEqual({ level: "high", reason: "unavailable" });
  expect(context.selectionIssue).toEqual({ level: "high", reason: "unavailable" });
  expect(setReasoningCalls).toBe(0);
});

test("a concurrent remembered-choice change refuses the click instead of applying unseen settings", async () => {
  const choices = new MemoryChatChoices();
  const manager = new ChatSelectionManager(choices);
  const scope = { kind: "pi" as const, profileId: null };
  const model = { provider: "anthropic", id: "claude-sonnet" };
  manager.rememberLevel(scope, model, "high");
  const driver = fakeDriver({
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    models: [{ provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" }],
    reasoningLevels: ["low", "high"],
  });
  const context = makeContext(driver);
  const registration = {
    capabilities: {
      steer: true,
      followUp: true,
      approvals: false,
      modelSwitch: true,
      reasoningLevels: true,
    },
    args: () => [],
    create: () => driver,
  };

  await expect(
    manager.setModel(context, registration, "pi", model, undefined, undefined, {
      level: "low",
      variant: null,
    }),
  ).rejects.toBeInstanceOf(ChatChoiceChangedError);
  expect(context.selection).toBeNull();
  expect(driver.state.model).toMatchObject({ id: "claude-sonnet" });
  expect(manager.rememberedLevel(scope, model)).toBe("high");
});

test("unknown opencode model writes are scoped to the active server generation", () => {
  const manager = new ChatSelectionManager(new MemoryChatChoices());
  const scope = { kind: "opencode" as const, profileId: null };
  const serverA = { url: "http://127.0.0.1:1", password: "a" };
  const serverB = { url: "http://127.0.0.1:2", password: "b" };

  manager.markModelWriteUnknown("s1", serverA);
  expect(manager.hasUnknownModelWrite("s1", scope, serverA)).toBe(true);
  expect(manager.hasUnknownModelWrite("s1", scope, serverB)).toBe(false);
  expect(manager.hasUnknownModelWrite("s1", { kind: "pi", profileId: null }, serverA)).toBe(false);
});
