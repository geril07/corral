import type { ChatStore } from "@corral/client/chat-store";
import { describeError } from "@corral/client/rpc-errors";
import type {
  ChatModelRef,
  ChatRememberedChoice,
  ChatSwitchTarget,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { CHAT_MODEL_UNCONFIRMED } from "@corral/protocol/chat";
import { modelKey, modelVisible, orderModels } from "@corral/protocol/models";
import { useModelPreferences } from "../settings/index.ts";
import type { AcpAgentDefinition, AgentSettings, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, LaunchSnapshot } from "@corral/protocol/rpc";
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useCorralClient } from "../connection/index.ts";
import { ModelPicker, type PickerModel } from "../../common/ui/index.ts";
import {
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  launchKey,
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
  /** Agent kinds that have a structured chat driver in this server build. */
  chatDriverKinds?: readonly AgentKind[] | undefined;
  /** Staged provider switch currently pending in the composer, if any. */
  stagedSwitch?: StagedProviderSwitch | null | undefined;
  /** Stages (or clears, with `null`) a provider switch for the next message. */
  onStageSwitch?: ((staged: StagedProviderSwitch | null) => void) | undefined;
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
  // The server's durable target wins; the prop is the local optimistic copy only until the
  // owning stage call settles and the workspace clears it.
  const effectiveStaged = serverStaged ?? stagedSwitch ?? null;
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
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  // A completed read is distinct from a read that has not happened: `memory` with no value means
  // the preview resolved with no remembered choice, and the click must still guard against a
  // concurrent change from another client.
  const [preview, setPreview] = useState<{
    key: string;
    memory: ChatRememberedChoice;
  } | null>(null);
  const previewSequence = useRef(0);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The chooser marks the next turn's choice, which is what a click here changes; the running
  // model stays visible on the answers that used it.
  const selection = state.selection ?? null;
  const chosen = selection?.model ?? state.model;
  const reported = chosen ? chatModelKey(chosen) : undefined;
  const sameModel =
    chosen !== null && state.model !== null && chatModelKey(chosen) === chatModelKey(state.model);
  const chosenEntry =
    reported === undefined
      ? undefined
      : state.models.find((model) => chatModelKey(model) === reported && model.stale !== true);
  // A selected model absent from a successful list is unconfirmed, not removed: plugins may still
  // be settling. A retained row marked stale is visible but is not that confirmation.
  const unconfirmedModel = selection !== null && chosenEntry === undefined && !sameModel;
  const chosenLevelsFromCatalog =
    state.modelsStatus === "ready" &&
    chosenEntry?.reasoningLevels !== undefined &&
    (state.model === null || reported !== chatModelKey(state.model));
  const currentModel = chosen ?? (chosenEntry === undefined ? null : chosenEntry);
  const currentEntry =
    chosenEntry ??
    (reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
      ? state.model
      : undefined);
  const preferences = useModelPreferences(launchScope(current));
  const favorite = (model: { provider: string | null; id: string }) =>
    preferences.policy.favorites.some((entry) => modelKey(entry) === modelKey(model));
  const options = launchOptions(profiles, agents, acpAgents);
  // A profile this build no longer lists still names the running chat's own agent.
  if (!options.some((option) => launchKey(option) === currentKey)) options.unshift(current);
  const driverSet = chatDriverKinds === undefined ? undefined : new Set(chatDriverKinds);
  const pickerInstances = launchPickerInstances(options);
  const instances = pickerInstances.map((item) => {
    if (item.key === currentKey) return item;
    if (driverSet !== undefined && !driverSet.has(item.kind)) {
      return {
        ...item,
        disabled: true,
        hint: "This agent has no structured chat driver.",
      };
    }
    return item;
  });
  const chooseInstance = (key: string) => {
    if (key === currentKey) {
      // Browsing (including arrow-key navigation) must not clear a staged target. The composer's
      // explicit cancel is the only way to discard it.
      if (effectiveStaged !== null) onClose();
      return;
    }
    const option = options.find((candidate) => launchKey(candidate) === key);
    const pickerItem = pickerInstances.find((candidate) => candidate.key === key);
    if (option === undefined || pickerItem === undefined) return;
    if (driverSet !== undefined && !driverSet.has(option.kind)) return;
    const profileModel = option.profile?.model;
    const modelRef: ChatModelRef | null =
      profileModel != null
        ? { provider: option.profile?.provider ?? null, id: profileModel }
        : option.model !== ""
          ? { provider: null, id: option.model }
          : null;
    const modelName =
      modelRef === null
        ? undefined
        : state.models.find(
            (model) => model.provider === modelRef.provider && model.id === modelRef.id,
          )?.name;
    onStageSwitch?.({
      key,
      label: option.profile?.name ?? modelName ?? pickerItem.name ?? modelRef?.id ?? option.kind,
      target: {
        kind: option.kind,
        profileId: option.profile?.id ?? null,
        profileRevision: option.profile?.revision ?? null,
        ...(option.acpAgent === null || option.acpAgent === undefined
          ? {}
          : { acpAgentId: option.acpAgent.id }),
        model: modelRef,
        level: null,
      },
    });
    onClose();
  };
  // The driver's own list is what this chat can run; the catalog only supplies order and favorites.
  const policy = preferences.policy;
  const shown = orderModels(
    policy,
    state.models.filter((model) => modelVisible(policy, model)),
  );
  const choiceOf = (
    model: { reasoningLevels?: string[] | undefined; variants?: string[] | undefined } | undefined,
  ) =>
    variantsSupported
      ? variantPickerKeys(model?.variants)
      : levelsSupported
        ? (model?.reasoningLevels ?? [])
        : [];
  const models: PickerModel[] = shown.map((model) => ({
    key: chatModelKey(model),
    name: model.name,
    provider: model.provider ?? undefined,
    detail:
      model.stale === true
        ? "Not in the latest live list"
        : model.id === model.name
          ? undefined
          : model.id,
    current: chatModelKey(model) === reported,
    disabled:
      model.stale === true ||
      !modelSwitchSupported ||
      state.modelsStatus === "error" ||
      state.modelsStatus === "loading",
    favorite: favorite(model),
    levels: choiceOf(model),
  }));
  // A policy that hides the chosen model must not hide that the chat is on it.
  const chosenName =
    chosenEntry?.name ??
    (chosen !== null && state.model !== null && chatModelKey(chosen) === chatModelKey(state.model)
      ? state.model.name
      : chosen?.id);
  if (
    chosen &&
    !shown.some((model) => chatModelKey(model) === chatModelKey(chosen)) &&
    reported !== undefined
  )
    models.unshift({
      key: reported,
      name: chosenName ?? reported,
      provider: chosen.provider ?? undefined,
      detail: unconfirmedModel
        ? "Current · not confirmed"
        : chosenEntry === undefined
          ? "Current"
          : "Current · hidden by filter",
      current: true,
      disabled: true,
      favorite: favorite(chosen),
      levels: choiceOf(chosenEntry),
    });
  // The levels are the selected model's, not the running one's: a queued or next-turn model may be
  // different, and offering the other model's levels would be a choice it cannot take. An
  // unconfirmed model has no reported levels: the native Default is not a prediction for it.
  const levels = variantsSupported
    ? unconfirmedModel
      ? []
      : choiceOf(currentEntry)
    : (currentEntry?.reasoningLevels ??
      (reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
        ? state.reasoningLevels
        : []));
  // A plain click on another model leaves the level or variant out, so the server applies the
  // remembered one. Read it for the highlighted candidate, and keep only a response for the latest
  // row; the request is scoped and reads no catalog.
  const previewsSupported =
    (levelsSupported || variantsSupported) &&
    state.modelsStatus !== "error" &&
    state.modelsStatus !== "loading";
  const reportHighlight = (key: string | null) => {
    const sequence = ++previewSequence.current;
    if (key === null || key === reported || !previewsSupported) {
      setPreview(null);
      return;
    }
    const model = state.models.find((candidate) => chatModelKey(candidate) === key);
    if (model === undefined) {
      setPreview(null);
      return;
    }
    const offered = choiceOf(model);
    // A model with no selectable reasoning level has nothing to preview; variants always have the
    // native Default, so that branch still reads the remembered choice.
    if (!variantsSupported && offered.length === 0) {
      setPreview(null);
      return;
    }
    void client.connection.api.models
      .thinking({
        scope: launchScope(current),
        model: { provider: model.provider, id: model.id },
      })
      .then(
        (memory) => {
          if (!mounted.current || previewSequence.current !== sequence) return;
          setPreview({ key, memory });
        },
        () => {
          if (mounted.current && previewSequence.current === sequence) setPreview(null);
        },
      );
  };
  const previewLevel: { key: string; level: string } | null = (() => {
    if (
      preview === null ||
      !previewsSupported ||
      typeof preview.memory !== "object" ||
      preview.memory === null
    )
      return null;
    const model = state.models.find((candidate) => chatModelKey(candidate) === preview.key);
    if (model === undefined) return null;
    const offered = choiceOf(model);
    const level = variantsSupported
      ? variantChoiceKey(preview.memory.variant)
      : (preview.memory.level ?? undefined);
    return level !== undefined && offered.includes(level) ? { key: preview.key, level } : null;
  })();
  // A level the live driver has not confirmed is stored, but it is not the choice a turn would
  // run on; marking it as selected here would claim it was applied.
  const selectionIssue = state.selectionIssue ?? null;
  const selectedLevel = (() => {
    if (selectionIssue !== null) return undefined;
    if (variantsSupported) {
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
  const apply = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await action();
    } catch (error) {
      setFailure(describeError(error));
    } finally {
      setBusy(false);
    }
  };
  const changeVariant = (
    model: Pick<ChatModelRef, "provider" | "id">,
    variant: ChatVariantChoice,
  ) => onSetModel({ provider: model.provider, id: model.id }, undefined, variant);
  const chooseModel = (key: string) => {
    const model = state.models.find((candidate) => chatModelKey(candidate) === key);
    if (!model || busy) return;
    if (key === reported) {
      onClose();
      return;
    }
    // A plain click uses the remembered level or variant the highlight previewed. The guard makes
    // a concurrent change from another client a visible refusal rather than a silent substitution.
    const expectedMemory =
      preview !== null && preview.key === key && previewsSupported ? preview.memory : undefined;
    void apply(async () => {
      await onSetModel(
        { provider: model.provider, id: model.id },
        undefined,
        undefined,
        expectedMemory,
      );
      if (mounted.current) onClose();
    });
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
      title={
        kind === "model" ? "Chat model" : variantsSupported ? "Model variant" : "Reasoning level"
      }
      anchor={anchor}
      restoreFocus="composer"
      focus={kind === "model" ? "search" : "thinking"}
      instances={instances}
      instance={effectiveStaged?.key ?? currentKey}
      onInstance={chooseInstance}
      models={models}
      onModel={chooseModel}
      modelStatus={
        state.modelsStatus === "error"
          ? "Could not load the model list."
          : state.modelsStatus === "loading"
            ? "Loading models…"
            : unconfirmedModel
              ? CHAT_MODEL_UNCONFIRMED
              : capabilitiesStatus
      }
      onRetryModels={
        (state.modelsStatus === "error" || unconfirmedModel) && onRefreshModels !== undefined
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
      levelTitle={variantsSupported ? "Variant" : "Thinking"}
      levelLabel={variantsSupported ? variantChoiceLabel : undefined}
      previewLevel={previewLevel}
      onHighlightModel={reportHighlight}
      onLevel={
        (variantsSupported ? modelSwitchSupported : levelsSupported) &&
        state.modelsStatus !== "error" &&
        state.modelsStatus !== "loading"
          ? (level) =>
              void apply(() =>
                variantsSupported
                  ? currentModel === null
                    ? Promise.resolve()
                    : changeVariant(currentModel, variantChoiceOf(level))
                  : onSetReasoning(level),
              )
          : undefined
      }
      onModelLevel={
        (levelsSupported || variantsSupported) &&
        modelSwitchSupported &&
        state.modelsStatus !== "error" &&
        state.modelsStatus !== "loading"
          ? (key, level) => {
              const model = state.models.find((candidate) => chatModelKey(candidate) === key);
              if (model)
                void apply(async () => {
                  await onSetModel(
                    { provider: model.provider, id: model.id },
                    variantsSupported ? undefined : level,
                    variantsSupported ? variantChoiceOf(level) : undefined,
                  );
                  if (mounted.current) onClose();
                });
            }
          : undefined
      }
      levelsPending={
        !variantsSupported && state.reasoningStatus === "loading" && !chosenLevelsFromCatalog
      }
      onRetryStatus={
        chatCapabilitiesUnknown && chatCapabilitiesFailed && capabilitiesStatusShown
          ? onRetryChatCapabilities
          : undefined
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
          : variantsSupported
            ? undefined
            : !levelsSupported
              ? "This agent does not support changing reasoning."
              : state.reasoningStatus === "error" && !chosenLevelsFromCatalog
                ? "Could not load reasoning levels."
                : undefined)
      }
      error={failure}
      busy={busy || state.modelSelectionPending === true}
      onClose={onClose}
    />
  );
}
