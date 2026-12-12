import type { AcpAgentDefinition, AgentSettings, LaunchProfile } from "@corral/protocol/config";
import { CHAT_MODEL_UNCONFIRMED } from "@corral/protocol/chat";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { ModelContext } from "@corral/protocol/models";
import { modelKey } from "@corral/protocol/models";
import {
  variantChoiceKey,
  variantChoiceLabel,
  variantChoiceOf,
  variantPickerKeys,
} from "../../common/chat-variants.ts";
import { useModelMenu } from "../settings/index.ts";
import {
  Button,
  ModelPicker,
  type PickerInstance,
  type PickerModel,
} from "../../common/ui/index.ts";
import {
  launchKey,
  launchScope,
  catalogLaunchModel,
  launchCatalogRow,
  launchName,
  launchOptions,
  modelOverride,
  launchCurrentModelRow,
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  CURRENT_ROW_KEY,
  type ChatSupport,
  type LaunchSelection,
} from "./launch-choice.ts";

export function ChatSupportNotice({
  support,
  failed,
  onRetry,
  action,
}: {
  support: ChatSupport;
  failed?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  /** The explicit way out when Chat cannot be confirmed; never submitted on its own. */
  action?: { label: string; onClick: () => void } | undefined;
}) {
  if (support === "supported") return null;
  if (support === "unsupported")
    return <span className="text-xs text-muted-foreground">Terminal only</span>;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground" role="status">
        {failed === true ? CHAT_SUPPORT_CHECK_FAILED : CHAT_SUPPORT_CHECK_PENDING}
      </span>
      {failed === true && onRetry !== undefined && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
      {failed === true && action !== undefined && (
        <Button size="sm" variant="ghost" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </span>
  );
}

export function launchPickerInstances(options: readonly LaunchSelection[]): PickerInstance[] {
  return options.map((option) => ({
    key: launchKey(option),
    kind: option.kind,
    name: launchName(option),
    ...(option.acpAgent
      ? {}
      : option.profile
        ? {
            badge: option.profile.name
              .split(/[\s_-]+/)
              .map((word) => word[0] ?? "")
              .join("")
              .slice(0, 2)
              .toUpperCase(),
            detail: option.profile.provider ?? option.profile.model ?? "Configured profile",
          }
        : { detail: "Native defaults" }),
  }));
}

/** The same launch selection for a new task and an additional agent; neither invents a catalog. */
export function AgentLaunchPicker({
  title,
  context,
  anchor,
  restoreFocus,
  profiles,
  agents,
  acpAgents,
  selection,
  defaultSelection,
  onChange,
  onCommit,
  onClose,
  error,
  busy,
  blocked,
  footer,
  thinkingEnabled = false,
  focus = "search",
}: {
  title: string;
  context?: ModelContext | undefined;
  anchor?: RefObject<HTMLElement | null> | undefined;
  restoreFocus?: "anchor" | "dialog" | "composer" | undefined;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  /** The configured local ACP agents this picker offers beside the built-in ones. */
  acpAgents?: Readonly<Record<string, AcpAgentDefinition>> | undefined;
  selection: LaunchSelection;
  /** The launch the effective task settings name; a different model here is an override. */
  defaultSelection?: LaunchSelection | undefined;
  onChange: (selection: LaunchSelection, reason: "instance" | "model") => void;
  onCommit: (selection: LaunchSelection) => void;
  onClose: () => void;
  error?: string | undefined;
  busy?: boolean | undefined;
  blocked?: boolean | undefined;
  /** The new-launch view choice; a picker footer never carries status or management actions. */
  footer?: React.ReactNode;
  thinkingEnabled?: boolean;
  focus?: "search" | "thinking";
}) {
  const [highlight, setHighlight] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const options = launchOptions(profiles, agents, acpAgents);
  const key = launchKey(selection);
  const instances = launchPickerInstances(options);
  const menu = useModelMenu({
    scope: launchScope(selection),
    context: context ?? {},
    ...(selection.profile ? { expectedProfileRevision: selection.profile.revision } : {}),
  });
  // The configured default names this instance; another instance has no configured model of its
  // own, so its baseline is the native default.
  const catalogUsable = menu.catalog?.status === "ready" || menu.catalog?.status === "partial";
  const configured =
    defaultSelection !== undefined && launchKey(defaultSelection) === key
      ? defaultSelection
      : undefined;
  const configuredRow =
    configured === undefined ? undefined : launchCatalogRow(configured, menu.all);
  // OpenCode has no model launch flag: a model chosen for its chat is carried on the session and
  // applied before the first prompt, so the picker offers catalog rows and remembers the ref
  // instead of a flag value.
  const chatCarriesModel = thinkingEnabled && selection.kind === "opencode";
  const expectedRef = chatCarriesModel ? selection.expectedModel : undefined;
  const modelSelectable = (model: (typeof menu.all)[number]): boolean =>
    chatCarriesModel ? model.provider !== null : catalogLaunchModel(selection, model) !== undefined;
  const currentRow =
    expectedRef === undefined
      ? chatCarriesModel
        ? undefined
        : launchCatalogRow(selection, menu.all)
      : menu.all.find(
          (model) => model.provider === expectedRef.provider && model.id === expectedRef.id,
        );
  const supportsThinking = selection.kind === "pi" || selection.kind === "claude";
  const supportsVariants = selection.kind === "opencode";
  const choiceValues = (
    model: { reasoningLevels?: string[] | undefined; variants?: string[] | undefined } | undefined,
  ) =>
    supportsVariants
      ? variantPickerKeys(model?.variants)
      : supportsThinking
        ? (model?.reasoningLevels ?? [])
        : [];
  const rememberedFor = (model: { provider: string | null; id: string } | undefined) =>
    thinkingEnabled && catalogUsable && model !== undefined
      ? menu.catalog?.rememberedThinking?.find((entry) => modelKey(entry.model) === modelKey(model))
      : undefined;
  const currentMemory = rememberedFor(currentRow);
  const currentVariantMemory =
    currentMemory?.variant === undefined ? undefined : variantChoiceKey(currentMemory.variant);
  const highlighted =
    highlight === null ? undefined : menu.models.find((model) => modelKey(model) === highlight);
  const highlightMemory = rememberedFor(highlighted);
  const launchPreview = (() => {
    if (
      !thinkingEnabled ||
      highlighted === undefined ||
      highlighted === currentRow ||
      !catalogUsable ||
      highlightMemory === undefined
    )
      return null;
    const offered = choiceValues(highlighted);
    const level = supportsVariants
      ? variantChoiceKey(highlightMemory.variant)
      : (highlightMemory.level ?? undefined);
    return level !== undefined && offered.includes(level) ? { key: highlight!, level } : null;
  })();
  const expectedKnown =
    expectedRef !== undefined &&
    menu.all.some(
      (model) => model.provider === expectedRef.provider && model.id === expectedRef.id,
    );
  // The catalog is filtered by the user's visibility policy; a restored choice that the policy
  // hides is still known and selectable, not unconfirmed.
  const unconfirmedCurrent = chatCarriesModel && expectedRef !== undefined && !expectedKnown;
  const current = chatCarriesModel
    ? expectedRef !== undefined &&
      !menu.models.some(
        (model) => model.provider === expectedRef.provider && model.id === expectedRef.id,
      )
      ? {
          key: CURRENT_ROW_KEY,
          name: expectedRef.id,
          current: true,
          disabled: blocked,
          detail: expectedKnown ? "Current · hidden by filter" : "Current · not confirmed",
        }
      : undefined
    : launchCurrentModelRow(selection, menu.all, menu.models.map(modelKey), blocked);
  const models: PickerModel[] = [
    // The synthetic row already names a configured default in its detail; one mark per row.
    ...(current ? [current] : []),
    ...menu.models.map((model) => ({
      key: modelKey(model),
      name: model.name,
      provider: model.provider ?? undefined,
      detail: modelSelectable(model) ? model.id : "Not selectable by this launch adapter/provider",
      // A failed refresh keeps the last known rows visible, but they are not fresh validation of
      // a choice; the configured/current row and an explicit Retry remain the safe paths.
      disabled: blocked || !modelSelectable(model) || menu.catalog?.status === "stale",
      favorite: menu.favorite(model),
      current: currentRow === undefined ? false : modelKey(currentRow) === modelKey(model),
      default: configuredRow !== undefined && modelKey(configuredRow) === modelKey(model),
      levels: thinkingEnabled ? choiceValues(model) : undefined,
    })),
  ];
  // Another instance means another runtime and model space: the previous model text is not
  // carried over, because doing so would switch the model silently.
  // Re-picking the instance already shown changes nothing, so its configured model stays.
  const select = (option: LaunchSelection) =>
    onChange(
      launchKey(option) === key
        ? {
            ...option,
            model: selection.model,
            thinking: selection.thinking,
            expectedModel: selection.expectedModel,
          }
        : { ...option, model: "" },
      "instance",
    );
  return (
    <ModelPicker
      focus={focus}
      title={title}
      anchor={anchor}
      restoreFocus={restoreFocus}
      instances={instances}
      instance={key}
      onInstance={(next) => {
        const option = options.find((candidate) => launchKey(candidate) === next);
        if (option) select(option);
      }}
      models={models}
      onModel={(model) => {
        if (model === CURRENT_ROW_KEY) {
          onCommit(selection);
          return;
        }
        const reported = menu.models.find((m) => modelKey(m) === model);
        if (reported === undefined) return;
        if (chatCarriesModel) {
          if (reported.provider === null) return;
          const offered = variantPickerKeys(reported.variants);
          const memory = rememberedFor(reported);
          const previewed =
            launchPreview?.key === modelKey(reported)
              ? variantChoiceOf(launchPreview.level)
              : undefined;
          const variant =
            previewed ??
            (memory?.variant !== undefined && offered.includes(variantChoiceKey(memory.variant)!)
              ? memory.variant
              : undefined);
          const rememberedVariant =
            variant === undefined
              ? undefined
              : {
                  model: { provider: reported.provider, id: reported.id },
                  variant,
                  remembered: true,
                };
          const target = {
            ...selection,
            model: "",
            expectedModel: { provider: reported.provider, id: reported.id },
            thinking: rememberedVariant,
          };
          onChange(target, "model");
          onCommit(target);
          return;
        }
        const value = catalogLaunchModel(selection, reported);
        if (value === undefined) return;
        const commit = (level: string | null) => {
          if (!mounted.current) return;
          const remembered =
            level !== null && reported.reasoningLevels?.includes(level)
              ? { model: { provider: reported.provider, id: reported.id }, level, remembered: true }
              : undefined;
          const target = {
            ...selection,
            model: value,
            expectedModel:
              selection.kind === "pi" || selection.kind === "claude"
                ? { provider: reported.provider, id: reported.id }
                : undefined,
            thinking: remembered,
          };
          onChange(target, "model");
          onCommit(target);
        };
        if (!thinkingEnabled || !supportsThinking || !catalogUsable) {
          commit(null);
          return;
        }
        // The click uses exactly the value this picker loaded and could have previewed; a fresh
        // read here could apply another client's change the user never saw.
        commit(
          launchPreview?.key === modelKey(reported)
            ? launchPreview.level
            : (rememberedFor(reported)?.level ?? null),
        );
      }}
      previewLevel={launchPreview}
      onHighlightModel={setHighlight}
      levels={
        thinkingEnabled && (supportsThinking || supportsVariants) && catalogUsable
          ? currentRow === undefined && chatCarriesModel
            ? []
            : choiceValues(currentRow)
          : undefined
      }
      levelTitle={supportsVariants ? "Variant" : "Thinking"}
      levelLabel={supportsVariants ? variantChoiceLabel : undefined}
      level={
        selection.thinking?.variant !== undefined
          ? variantChoiceKey(selection.thinking.variant)
          : (selection.thinking?.level ??
            (supportsVariants ? currentVariantMemory : currentMemory?.level))
      }
      onLevel={
        thinkingEnabled &&
        (supportsThinking || supportsVariants) &&
        catalogUsable &&
        currentRow !== undefined &&
        choiceValues(currentRow).length > 0
          ? (level) => {
              // The draft carries the explicit choice into the actual launch; writing the shared
              // preference here would make a picker click outlive the draft that never started.
              const model = { provider: currentRow.provider, id: currentRow.id };
              const target = {
                ...selection,
                thinking: supportsVariants
                  ? { model, variant: variantChoiceOf(level) }
                  : { model, level },
              };
              onChange(target, "model");
              onCommit(target);
            }
          : undefined
      }
      error={error}
      busy={busy}
      loading={menu.pickerLoading}
      modelStatus={unconfirmedCurrent ? CHAT_MODEL_UNCONFIRMED : menu.pickerStatus}
      onRetryStatus={unconfirmedCurrent ? (menu.pickerRetry ?? menu.refresh) : menu.pickerRetry}
      reasoningStatus={
        !thinkingEnabled
          ? "Thinking or a variant cannot be selected before launch for this agent."
          : !catalogUsable
            ? supportsVariants
              ? "Variants have not been confirmed."
              : "Reasoning levels have not been confirmed."
            : undefined
      }
      footer={footer}
      onInstanceEnter={() => onCommit(selection)}
      onQuickChoice={(index) => {
        if (selection.profile || modelOverride(selection.model)) return;
        const native = options.filter((option) => option.profile === null)[index];
        if (native) {
          onChange(native, "instance");
          onCommit(native);
        }
      }}
      onClose={onClose}
    />
  );
}
