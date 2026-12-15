import type { ChatStore } from "@corral/client/chat-store";
import { describeError } from "@corral/client/rpc-errors";
import type {
  ChatModelRef,
  ChatRememberedChoice,
  ChatSwitchTarget,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { CHAT_MODEL_UNCONFIRMED } from "@corral/protocol/chat";
import type { ModelContext } from "@corral/protocol/models";
import { modelKey } from "@corral/protocol/models";
import { useModelMenu } from "../settings/index.ts";
import type { AcpAgentDefinition, AgentSettings, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, LaunchSnapshot } from "@corral/protocol/rpc";
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useCorralClient } from "../connection/index.ts";
import { ModelPicker, type ModelPickerHandle, type PickerModel } from "../../common/ui/index.ts";
import {
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  CONFIGURED_DEFAULT,
  launchKey,
  launchName,
  launchOptions,
  launchPickerInstances,
  launchScope,
  type LaunchSelection,
} from "../sessions/index.ts";
import {
  variantChoiceKey,
  variantChoiceLabel,
  variantChoiceOf,
  variantPickerKeys,
} from "../../common/chat-variants.ts";
import { chatModelKey } from "./chat-choices.ts";

/** A staged provider/profile switch waiting for the user's next message in the composer. */
export interface StagedProviderSwitch {
  readonly key: string;
  readonly label: string;
  readonly target: ChatSwitchTarget;
}

/** The center-column choice for an instance whose catalog cannot enumerate a model. */
const NATIVE_CHOICE_KEY = "\u0000native";

/** A staged target restored from server state, with configured names when the caller has them. */
export function stagedSwitchOf(
  target: ChatSwitchTarget,
  options: {
    profiles?: readonly LaunchProfile[] | undefined;
    acpAgents?: Readonly<Record<string, { label: string }>> | undefined;
    models?: readonly { provider: string | null; id: string; name: string }[] | undefined;
  } = {},
): StagedProviderSwitch {
  const key =
    target.profileId !== null
      ? `profile:${target.profileId}:${target.profileRevision ?? ""}`
      : target.acpAgentId != null
        ? `acp:${target.acpAgentId}`
        : `native:${target.kind}`;
  const profile =
    target.profileId === null
      ? undefined
      : options.profiles?.find((candidate) => candidate.id === target.profileId);
  const acpLabel =
    target.acpAgentId == null ? undefined : options.acpAgents?.[target.acpAgentId]?.label;
  const modelName =
    target.model === null
      ? undefined
      : options.models?.find(
          (candidate) =>
            candidate.provider === target.model?.provider && candidate.id === target.model?.id,
        )?.name;
  return {
    key,
    label:
      profile?.name ??
      acpLabel ??
      modelName ??
      target.model?.id ??
      target.acpAgentId ??
      target.kind,
    target,
  };
}

export interface ChatChoiceDialogProps {
  store: ChatStore;
  kind: "model" | "reasoning";
  agent: AgentKind;
  launch: LaunchSnapshot | null | undefined;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  /** The configured local ACP agents this chat may switch to, by id. */
  acpAgents?: Readonly<Record<string, AcpAgentDefinition>> | undefined;
  /** The workspace a browsed instance's catalog is discovered in. */
  context?: ModelContext | undefined;
  /** Agent kinds that have a structured chat driver in this server build. */
  chatDriverKinds?: readonly AgentKind[] | undefined;
  /** Staged provider switch currently pending in the composer, if any. */
  stagedSwitch?: StagedProviderSwitch | null | undefined;
  /** Stages (or clears, with `null`) a provider switch for the next message. */
  onStageSwitch?: ((staged: StagedProviderSwitch | null) => Promise<void> | void) | undefined;
  /** Whether the running driver supports changing reasoning. */
  levelsSupported: boolean;
  /** Whether the control is OpenCode's named variant instead of a thinking level. */
  variantsSupported?: boolean | undefined;
  modelSwitchSupported?: boolean | undefined;
  /** No driver record yet, so support is unknown rather than absent. */
  chatCapabilitiesUnknown?: boolean | undefined;
  /** The latest capabilities question failed; Retry asks again without changing the chat. */
  chatCapabilitiesFailed?: boolean | undefined;
  onRetryChatCapabilities?: (() => void) | undefined;
  anchor: RefObject<HTMLElement | null>;
  onSetModel: (
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
  ) => Promise<void>;
  onSetReasoning: (level: string) => Promise<void>;
  onRefreshModels?: (() => Promise<void>) | undefined;
  onClose: () => void;
}

/**
 * Changes the model and reasoning level of the running chat itself. It never launches: starting
 * another chat belongs to the task's own agent actions, so every other agent is refused here.
 */
export function ChatChoiceDialog({
  store,
  kind,
  agent,
  launch,
  profiles,
  agents,
  acpAgents = {},
  context = {},
  chatDriverKinds,
  stagedSwitch = null,
  onStageSwitch,
  levelsSupported,
  variantsSupported = false,
  modelSwitchSupported = true,
  chatCapabilitiesUnknown = false,
  chatCapabilitiesFailed = false,
  onRetryChatCapabilities,
  anchor,
  onSetModel,
  onSetReasoning,
  onRefreshModels,
  onClose,
}: ChatChoiceDialogProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const state = snapshot.state;
  const serverStaged =
    state.stagedSwitch == null
      ? null
      : stagedSwitchOf(state.stagedSwitch, { profiles, acpAgents, models: state.models });
  // The prop is the local optimistic copy and outranks a durable target from an earlier stage
  // call; the workspace clears it when its own stage call settles, so the server value wins then.
  const effectiveStaged = stagedSwitch ?? serverStaged ?? null;
  const current: LaunchSelection = {
    kind: agent,
    model: launch?.model ?? "",
    profile: launch?.profile
      ? { ...launch.profile, model: launch.model, provider: launch.provider }
      : null,
    acpAgent:
      launch?.acpAgentId == null
        ? null
        : {
            id: launch.acpAgentId,
            label: acpAgents[launch.acpAgentId]?.label ?? launch.acpAgentId,
          },
  };
  const currentKey = launchKey(current);
  const client = useCorralClient();
  const connection = useSyncExternalStore(
    client.connection.state.subscribe,
    client.connection.state.getSnapshot,
  );
  const [failure, setFailure] = useState<{ message: string; disconnected: boolean }>();
  const [failureAt, setFailureAt] = useState<"model" | "level">("model");
  // The option the user just activated, so pending and refusal feedback stays at that row.
  const [pendingOption, setPendingOption] = useState<string>();
  const [busy, setBusy] = useState(false);
  const options = launchOptions(profiles, agents, acpAgents).filter(
    (option) =>
      chatDriverKinds === undefined ||
      option.kind === agent ||
      chatDriverKinds.includes(option.kind),
  );
  // A profile this build no longer lists still names the running chat's own agent.
  if (!options.some((option) => launchKey(option) === currentKey)) options.unshift(current);
  const driverSet = chatDriverKinds === undefined ? undefined : new Set(chatDriverKinds);
  const pickerInstances = launchPickerInstances(options);
  // A PTY-only agent has no structured chat entry; its terminal flow is separate.
  const instances = pickerInstances;
  // The picker opens on the staged target when there is one, else the running agent. Rail
  // activation only changes which catalog is shown; it never stages or clears a switch.
  const committedKey = effectiveStaged?.key ?? currentKey;
  const [browsedKey, setBrowsedKey] = useState(committedKey);
  const browseOption = options.find((option) => launchKey(option) === browsedKey);
  const browseSelection: LaunchSelection =
    browseOption === undefined || browsedKey === currentKey
      ? current
      : { ...browseOption, model: "", expectedModel: undefined, thinking: undefined };
  const browseScope = launchScope(browseSelection);
  const browsingCommitted = browsedKey === committedKey;
  const browsingRunning = browsedKey === currentKey;
  const browserHasDriver = driverSet === undefined || driverSet.has(browseSelection.kind);
  const menu = useModelMenu(
    {
      scope: browseScope,
      context,
      ...(browseSelection.acpAgent ? { acpAgentId: browseSelection.acpAgent.id } : {}),
      expectedProfileRevision: browsingRunning
        ? current.profile?.revision
        : browseSelection.profile?.revision,
    },
    browsingRunning
      ? {
          scope: launchScope(current),
          context,
          ...(current.profile ? { profileRevision: current.profile.revision } : {}),
          models: state.models,
        }
      : undefined,
  );
  // A completed read is distinct from a read that has not happened: `memory` with no value means
  // the preview resolved with no remembered choice, and the click must still guard against a
  // concurrent change from another client.
  const [preview, setPreview] = useState<{
    key: string;
    browser: string;
    memory: ChatRememberedChoice;
  } | null>(null);
  const previewSequence = useRef(0);
  const mounted = useRef(false);
  // A confirmed choice closes the card through its exit animation; unmounting the host here would
  // drop the dialog the moment the click lands.
  const picker = useRef<ModelPickerHandle>(null);
  const closePicker = () => {
    if (picker.current) picker.current.close();
    else onClose();
  };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A disconnect blocks writes client-side; the connection banner stays the authority. The
  // transient refusal is derived away once the connection returns, so a deliberate retry can go
  // through without clearing an unrelated refusal from a connected attempt.
  const failureMessage =
    failure === undefined
      ? undefined
      : failure.disconnected && connection.status === "connected"
        ? undefined
        : failure.message;
  // The chooser marks the next turn's choice, which is what a click here changes; the running
  // model stays visible on the answers that used it. With a staged switch, the staged target is
  // the committed choice, so its catalog and levels are the ones to show.
  const selection = state.selection ?? null;
  const stagedModel = effectiveStaged?.target.model ?? null;
  const stagedLevel = effectiveStaged?.target.level ?? null;
  const stagedVariant = effectiveStaged?.target.variant;
  const committedModel = effectiveStaged !== null ? stagedModel : (selection?.model ?? state.model);
  const reported = committedModel ? chatModelKey(committedModel) : undefined;
  const sameModel =
    selection?.model != null &&
    state.model !== null &&
    chatModelKey(selection.model) === chatModelKey(state.model);
  const committedEntry =
    reported === undefined || !browsingCommitted
      ? undefined
      : menu.all.find((model) => chatModelKey(model) === reported && model.stale !== true);
  // A selected model absent from a successful list is unconfirmed, not removed: plugins may still
  // be settling. A retained row marked stale is visible but is not that confirmation.
  const unconfirmedModel =
    browsingRunning &&
    effectiveStaged === null &&
    selection !== null &&
    committedEntry === undefined &&
    !sameModel;
  const currentEntry =
    committedEntry ??
    (!browsingRunning
      ? undefined
      : reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
        ? state.model
        : undefined);
  const browsingVariants = browsingRunning
    ? variantsSupported
    : browseSelection.kind === "opencode";
  const browsingLevels = browsingRunning ? levelsSupported : browseSelection.kind !== "codex";
  const choiceOf = (
    model: { reasoningLevels?: string[] | undefined; variants?: string[] | undefined } | undefined,
  ) =>
    browsingVariants
      ? variantPickerKeys(model?.variants)
      : browsingLevels
        ? (model?.reasoningLevels ?? [])
        : [];
  const displayName = (model: { name: string; id: string }): string => {
    const name = model.name.trim();
    return name === "" ? model.id : name;
  };
  const catalogReady =
    menu.catalog !== undefined &&
    menu.catalog.status !== "error" &&
    menu.catalog.status !== "stale";
  const writeBlocked = !browserHasDriver || connection.status !== "connected";
  const models: PickerModel[] = menu.models.map((model) => ({
    key: chatModelKey(model),
    name: displayName(model),
    provider: model.provider ?? undefined,
    searchText: model.id,
    detail: model.stale === true ? "Not in the latest live list" : undefined,
    current: browsingCommitted && chatModelKey(model) === reported,
    disabled:
      writeBlocked ||
      model.stale === true ||
      (browsingRunning
        ? !modelSwitchSupported ||
          state.modelsStatus === "error" ||
          state.modelsStatus === "loading"
        : menu.catalog?.status === "stale" || menu.catalog?.status === "error"),
    favorite: menu.favorite(model),
    levels: choiceOf(model),
  }));
  // A policy that hides the chosen model must not hide that the chat is on it.
  const chosenName =
    committedEntry?.name ??
    (committedModel !== null &&
    state.model !== null &&
    chatModelKey(committedModel) === chatModelKey(state.model)
      ? state.model.name
      : committedModel?.id);
  if (
    browsingCommitted &&
    committedModel &&
    !menu.models.some((model) => chatModelKey(model) === chatModelKey(committedModel)) &&
    reported !== undefined
  )
    models.unshift({
      key: reported,
      name: displayName({ name: chosenName ?? reported, id: reported }),
      provider: committedModel.provider ?? undefined,
      searchText: committedModel.id,
      detail:
        unconfirmedModel || (!browsingRunning && committedEntry === undefined)
          ? "Current · not confirmed"
          : committedEntry === undefined
            ? "Current"
            : "Current · hidden by filter",
      current: true,
      disabled: true,
      favorite: menu.favorite(committedModel),
      levels: choiceOf(committedEntry),
    });
  // A provider with no enumerable models still supports an explicit native launch; it is a
  // center-column choice, never something a rail click stages.
  if (
    !browsingRunning &&
    browseOption !== undefined &&
    browserHasDriver &&
    (menu.models.length === 0 || menu.catalog?.status === "stale") &&
    !menu.pickerLoading
  )
    models.push({
      key: NATIVE_CHOICE_KEY,
      name: CONFIGURED_DEFAULT,
      detail: "Native defaults",
      disabled: writeBlocked,
    });
  // The levels are the committed model's, not the running one's: a staged target may be another
  // provider, and offering the running model's levels would be a choice it cannot take.
  const levels = !browsingCommitted
    ? []
    : browsingVariants
      ? unconfirmedModel || (effectiveStaged === null && selection !== null && !sameModel)
        ? choiceOf(committedEntry)
        : choiceOf(currentEntry)
      : (currentEntry?.reasoningLevels ??
        (reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
          ? state.reasoningLevels
          : []));
  // A plain click on another model leaves the level or variant out, so the server applies the
  // remembered one. Read it for the highlighted candidate in the browsed instance, and keep only a
  // response for the latest row; the request is scoped and reads no catalog.
  const previewsSupported = catalogReady && (browsingLevels || browsingVariants);
  const reportHighlight = (key: string | null) => {
    const sequence = ++previewSequence.current;
    if (key === null || (browsingCommitted && key === reported) || !previewsSupported) {
      setPreview(null);
      return;
    }
    const model = menu.all.find((candidate) => chatModelKey(candidate) === key);
    if (model === undefined) {
      setPreview(null);
      return;
    }
    const offered = choiceOf(model);
    // A model with no selectable reasoning level has nothing to preview; variants always have the
    // native Default, so that branch still reads the remembered choice.
    if (!browsingVariants && offered.length === 0) {
      setPreview(null);
      return;
    }
    void client.connection.api.models
      .thinking({
        scope: browseScope,
        ...(browseSelection.acpAgent ? { acpAgentId: browseSelection.acpAgent.id } : {}),
        model: { provider: model.provider, id: model.id },
      })
      .then(
        (memory) => {
          if (!mounted.current || previewSequence.current !== sequence) return;
          setPreview({ key, browser: browsedKey, memory });
        },
        () => {
          if (mounted.current && previewSequence.current === sequence) setPreview(null);
        },
      );
  };
  const previewLevel: { key: string; level: string } | null = (() => {
    if (
      preview === null ||
      preview.browser !== browsedKey ||
      !previewsSupported ||
      typeof preview.memory !== "object" ||
      preview.memory === null
    )
      return null;
    const model = menu.all.find((candidate) => chatModelKey(candidate) === preview.key);
    if (model === undefined) return null;
    const offered = choiceOf(model);
    const level = browsingVariants
      ? variantChoiceKey(preview.memory.variant)
      : (preview.memory.level ?? undefined);
    return level !== undefined && offered.includes(level) ? { key: preview.key, level } : null;
  })();
  // A level the live driver has not confirmed is stored, but it is not the choice a turn would
  // run on; marking it as selected here would claim it was applied.
  const selectionIssue = state.selectionIssue ?? null;
  const selectedLevel = (() => {
    if (!browsingCommitted || selectionIssue !== null) return undefined;
    if (effectiveStaged !== null) {
      if (browsingVariants)
        return stagedVariant === undefined ? undefined : variantChoiceKey(stagedVariant);
      return stagedLevel ?? undefined;
    }
    if (browsingVariants) {
      if (selection?.variant !== undefined) return variantChoiceKey(selection.variant);
      // An untouched selection leaves the native variant alone only on the same model; another
      // model starts from its own Default and has no prediction to show here.
      return unconfirmedModel || (selection !== null && !sameModel)
        ? undefined
        : variantChoiceKey(state.variant);
    }
    return selection === null
      ? state.reasoning
      : (selection.level ??
          (reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
            ? state.reasoning
            : null));
  })();
  const apply = async (action: () => Promise<void>, at: "model" | "level" = "model") => {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    setFailureAt(at);
    try {
      await action();
    } catch (error) {
      const message = describeError(error);
      setFailure({ message, disconnected: message.includes("not connected to the server") });
    } finally {
      setBusy(false);
    }
  };
  const stagedSwitchFor = (
    model: ChatModelRef | null,
    level: string | null,
    variant: ChatVariantChoice | undefined,
  ): StagedProviderSwitch => ({
    key: browsedKey,
    label: launchName(browseSelection),
    target: {
      kind: browseSelection.kind,
      profileId: browseSelection.profile?.id ?? null,
      profileRevision: browseSelection.profile?.revision ?? null,
      ...(browseSelection.acpAgent === null || browseSelection.acpAgent === undefined
        ? {}
        : { acpAgentId: browseSelection.acpAgent.id }),
      model,
      level,
      ...(variant === undefined ? {} : { variant }),
    },
  });
  const connected = () => {
    if (connection.status === "connected") return;
    throw new Error("not connected to the server");
  };
  const commitStaged = (
    model: ChatModelRef | null,
    level: string | null,
    variant?: ChatVariantChoice,
    at: "model" | "level" = "model",
  ) =>
    apply(async () => {
      connected();
      await onStageSwitch?.(stagedSwitchFor(model, level, variant));
      if (mounted.current) closePicker();
    }, at);
  const commitRunning = (
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
    at: "model" | "level" = "model",
  ) =>
    apply(async () => {
      connected();
      await onSetModel(model, level, variant, expectedMemory);
      // The write is confirmed before the staged switch is retired: a refusal leaves the target
      // exactly as it was so the next message cannot silently go to the running agent.
      if (effectiveStaged !== null) await onStageSwitch?.(null);
      if (mounted.current) closePicker();
    }, at);
  const chosenMemory = (
    model: { provider: string | null; id: string },
    key: string,
  ): ChatRememberedChoice | undefined => {
    if (preview !== null && preview.browser === browsedKey && preview.key === key)
      return preview.memory;
    const entry = menu.catalog?.rememberedThinking?.find(
      (candidate) => modelKey(candidate.model) === modelKey(model),
    );
    return entry === undefined
      ? undefined
      : { level: entry.level ?? null, variant: entry.variant ?? null };
  };
  const chosenLevel = (
    model: { provider: string | null; id: string; reasoningLevels?: string[] | undefined },
    key: string,
  ): string | undefined => {
    const level = chosenMemory(model, key)?.level ?? undefined;
    return level !== undefined && (model.reasoningLevels ?? []).includes(level) ? level : undefined;
  };
  const chosenVariant = (
    model: { provider: string | null; id: string; variants?: string[] | undefined },
    key: string,
  ): ChatVariantChoice | undefined => {
    const memory = chosenMemory(model, key);
    if (memory === undefined || memory.variant === null) return undefined;
    const offered = variantPickerKeys(model.variants);
    return offered.includes(variantChoiceKey(memory.variant)!) ? memory.variant : undefined;
  };
  const chooseModel = (key: string) => {
    if (busy) return;
    if (key === NATIVE_CHOICE_KEY) {
      if (!browsingRunning) void commitStaged(null, null);
      else closePicker();
      return;
    }
    const model = menu.all.find((candidate) => chatModelKey(candidate) === key);
    if (!model || model.stale === true) return;
    // Confirming the identical committed choice closes without a session write; reselecting it
    // still makes it the shared default model.
    if (browsingCommitted && key === reported) {
      const memory = client.modelMemory;
      if (
        memory !== undefined &&
        (browseSelection.kind !== "acp" || browseSelection.acpAgent != null)
      ) {
        void memory
          .remember({
            target: {
              kind: browseSelection.kind,
              profileId: browseSelection.profile?.id ?? null,
              profileRevision: browseSelection.profile?.revision ?? null,
              ...(browseSelection.kind === "acp" && browseSelection.acpAgent
                ? { acpAgentId: browseSelection.acpAgent.id }
                : {}),
              model: { provider: model.provider, id: model.id },
            },
          })
          .catch(() => undefined);
      }
      closePicker();
      return;
    }
    const ref = { provider: model.provider, id: model.id };
    // A plain click uses the remembered level or variant the highlight previewed. The guard makes
    // a concurrent change from another client a visible refusal rather than a silent substitution.
    const expectedMemory =
      browsingRunning && preview !== null && preview.key === key && previewsSupported
        ? preview.memory
        : undefined;
    if (browsingRunning) {
      void commitRunning(ref, undefined, undefined, expectedMemory);
      return;
    }
    void commitStaged(
      ref,
      browsingVariants ? null : (chosenLevel(model, key) ?? null),
      browsingVariants ? chosenVariant(model, key) : undefined,
    );
  };
  const chooseLevel = (level: string) => {
    if (!browsingCommitted) return;
    // Re-confirming the option already in effect is a close, not another write.
    if (level === selectedLevel) {
      closePicker();
      return;
    }
    const model = effectiveStaged !== null ? stagedModel : (currentEntry ?? null);
    if (model === null) return;
    const ref = { provider: model.provider, id: model.id };
    const variant = browsingVariants ? variantChoiceOf(level) : undefined;
    setPendingOption(level);
    if (effectiveStaged !== null || !browsingRunning) {
      void commitStaged(ref, browsingVariants ? null : level, variant, "level").finally(() =>
        setPendingOption(undefined),
      );
      return;
    }
    void apply(async () => {
      connected();
      if (browsingVariants) await onSetModel(ref, undefined, variant);
      else await onSetReasoning(level);
      if (effectiveStaged !== null) await onStageSwitch?.(null);
      if (mounted.current) closePicker();
    }, "level").finally(() => setPendingOption(undefined));
  };
  const chooseModelLevel = (key: string, level: string) => {
    const model = menu.all.find((candidate) => chatModelKey(candidate) === key);
    if (!model || model.stale === true) return;
    if (browsingCommitted && key === reported && level === selectedLevel) {
      closePicker();
      return;
    }
    const ref = { provider: model.provider, id: model.id };
    const variant = browsingVariants ? variantChoiceOf(level) : undefined;
    setPendingOption(level);
    if (browsingRunning) {
      void commitRunning(
        ref,
        browsingVariants ? undefined : level,
        variant,
        undefined,
        "level",
      ).finally(() => setPendingOption(undefined));
      return;
    }
    void commitStaged(ref, browsingVariants ? null : level, variant, "level").finally(() =>
      setPendingOption(undefined),
    );
  };
  // An unanswered `chat.capabilities` is not a driver that declared "no": say which it is, and
  // offer the check again in the same list instead of calling the control unsupported.
  const capabilitiesStatus = chatCapabilitiesUnknown
    ? chatCapabilitiesFailed
      ? CHAT_SUPPORT_CHECK_FAILED
      : CHAT_SUPPORT_CHECK_PENDING
    : undefined;
  // The list status prefers the live catalog's own loading/failure sentence, so a capabilities
  // Retry must not appear next to it: that button would retry a status the dialog is not showing.
  const capabilitiesStatusShown =
    state.modelsStatus !== "error" && state.modelsStatus !== "loading";
  return (
    <ModelPicker
      ref={picker}
      title={
        kind === "model" ? "Chat model" : variantsSupported ? "Model variant" : "Reasoning level"
      }
      anchor={anchor}
      restoreFocus="composer"
      focus={kind === "model" ? "search" : "thinking"}
      instances={instances}
      instance={browsedKey}
      onInstance={(key) => {
        if (key === browsedKey) return;
        previewSequence.current += 1;
        setPreview(null);
        setFailure(undefined);
        setBrowsedKey(key);
      }}
      models={!browsingRunning && menu.pickerLoading ? [] : models}
      onModel={chooseModel}
      checking={!browsingRunning && menu.refreshing}
      onRefresh={menu.refreshInventory}
      refreshHint={menu.refreshHint}
      partial={!browsingRunning && menu.partial}
      loading={!browsingRunning && menu.pickerLoading}
      modelStatus={
        !browsingRunning
          ? menu.pickerStatus
          : connection.status !== "connected"
            ? "Disconnected. Reconnect to load models."
            : state.modelsStatus === "error"
              ? "Could not load the model list."
              : state.modelsStatus === "loading"
                ? "Loading models…"
                : unconfirmedModel
                  ? CHAT_MODEL_UNCONFIRMED
                  : capabilitiesStatus
      }
      onRetryModels={
        browsingRunning &&
        (state.modelsStatus === "error" || unconfirmedModel) &&
        onRefreshModels !== undefined
          ? () =>
              void apply(async () => {
                try {
                  await onRefreshModels();
                } catch {
                  // The catalog status owns the error, so a later successful refresh clears it.
                }
              })
          : undefined
      }
      levels={levels}
      level={selectedLevel}
      levelTitle={browsingVariants ? "Variant" : "Thinking"}
      levelLabel={browsingVariants ? variantChoiceLabel : undefined}
      previewLevel={previewLevel}
      onHighlightModel={reportHighlight}
      onLevel={
        browsingCommitted &&
        browserHasDriver &&
        !writeBlocked &&
        catalogReady &&
        (browsingVariants ? modelSwitchSupported : browsingLevels) &&
        levels.length > 0
          ? chooseLevel
          : undefined
      }
      onModelLevel={
        browserHasDriver &&
        !writeBlocked &&
        catalogReady &&
        (browsingLevels || browsingVariants) &&
        (browsingRunning ? modelSwitchSupported : true)
          ? chooseModelLevel
          : undefined
      }
      levelsPending={
        browsingRunning &&
        !browsingVariants &&
        state.reasoningStatus === "loading" &&
        !(state.modelsStatus === "ready" && currentEntry?.reasoningLevels !== undefined)
      }
      onRetryStatus={
        browsingRunning
          ? chatCapabilitiesUnknown && chatCapabilitiesFailed && capabilitiesStatusShown
            ? onRetryChatCapabilities
            : undefined
          : menu.pickerRetry
      }
      reasoningStatus={
        capabilitiesStatus ??
        (selectionIssue !== null
          ? selectionIssue.variant !== undefined
            ? `The selected variant is ${
                selectionIssue.reason === "unavailable" ? "no longer available" : "unconfirmed"
              }. Choose another variant.`
            : selectionIssue.reason === "unavailable"
              ? "The selected thinking level is no longer available. Choose another level."
              : "The selected thinking level could not be confirmed. Choose another level."
          : browsingVariants
            ? undefined
            : !browsingLevels
              ? "This agent does not support changing reasoning."
              : state.reasoningStatus === "error" &&
                  browsingRunning &&
                  !(state.modelsStatus === "ready" && currentEntry?.reasoningLevels !== undefined)
                ? "Could not load reasoning levels."
                : undefined)
      }
      error={failureAt === "model" ? failureMessage : undefined}
      levelError={failureAt === "level" ? failureMessage : undefined}
      pendingLevel={pendingOption}
      busy={busy || state.modelSelectionPending === true}
      onClose={onClose}
    />
  );
}
