import type { AcpAgentDefinition, AgentSettings, LaunchProfile } from "@corral/protocol/config";
import {
  CHAT_MODEL_UNCONFIRMED,
  type ChatModelRef,
  type ChatRememberedChoice,
  type ChatVariantChoice,
} from "@corral/protocol/chat";
import { useEffect, useRef, useState, type Ref, type RefObject } from "react";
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
  type ModelPickerHandle,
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
  launchCurrentModelRow,
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  CONFIGURED_DEFAULT,
  CURRENT_ROW_KEY,
  type ChatSupport,
  type LaunchSelection,
} from "./launch-choice.ts";

export function ChatSupportNotice({
  support,
  failed,
  onRetry,
}: {
  support: ChatSupport;
  failed?: boolean | undefined;
  onRetry?: (() => void) | undefined;
}) {
  if (support === "supported" || support === "unsupported") return null;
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
    </span>
  );
}

export function launchPickerInstances(options: readonly LaunchSelection[]): PickerInstance[] {
  return options.map((option) => ({
    key: launchKey(option),
    kind: option.kind,
    name: launchName(option),
    ...(option.profile
      ? {
          badge: option.profile.name
            .split(/[\s_-]+/)
            .map((word) => word[0] ?? "")
            .join("")
            .slice(0, 2)
            .toUpperCase(),
        }
      : {}),
  }));
}

/** A center-column choice for an agent whose models cannot be enumerated. */
const NATIVE_ROW_KEY = "\u0000native";

function displayName(model: { name: string; id: string }): string {
  const name = model.name.trim();
  return name === "" ? model.id : name;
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
  excludedKinds,
  onRememberedThinkingUnavailable,
  ref,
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
  onChange: (selection: LaunchSelection, reason: "instance" | "model" | "level") => void;
  onCommit: (selection: LaunchSelection) => void;
  onClose: () => void;
  error?: string | undefined;
  busy?: boolean | undefined;
  blocked?: boolean | undefined;
  /** The new-launch view choice; a picker footer never carries status or management actions. */
  footer?: React.ReactNode;
  thinkingEnabled?: boolean;
  focus?: "search" | "thinking";
  /** Agent kinds this build has no structured chat driver for; their PTY flow is separate. */
  excludedKinds?: readonly string[] | undefined;
  /**
   * Reports a remembered level or variant the catalog does not offer when its model is
   * explicitly selected in a new task. Retry's change-target flow omits this callback.
   */
  onRememberedThinkingUnavailable?:
    | ((info: { model: ChatModelRef; name: string; choice: ChatRememberedChoice }) => void)
    | undefined;
  /** Closes the picker through its exit animation once a commit has landed. */
  ref?: Ref<ModelPickerHandle> | undefined;
}) {
  const [browsedKey, setBrowsedKey] = useState(() => launchKey(selection));
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const key = launchKey(selection);
  const options = launchOptions(profiles, agents, acpAgents).filter(
    (option) => launchKey(option) === key || excludedKinds?.includes(option.kind) !== true,
  );
  const instances = launchPickerInstances(options);
  const browseOption = options.find((option) => launchKey(option) === browsedKey);
  const browsing = browseOption !== undefined && browsedKey !== key;
  // Browsing loads this instance's own catalog; the committed draft is not written until a
  // center or right column action names a model.
  const browseSelection: LaunchSelection =
    browseOption === undefined || !browsing
      ? selection
      : {
          ...browseOption,
          model: "",
          expectedModel: undefined,
          thinking: undefined,
        };
  const menu = useModelMenu({
    scope: launchScope(browseSelection),
    context: context ?? {},
    ...(browseSelection.acpAgent ? { acpAgentId: browseSelection.acpAgent.id } : {}),
    ...(browseSelection.profile
      ? { expectedProfileRevision: browseSelection.profile.revision }
      : {}),
  });
  const catalogUsable = menu.catalog?.status === "ready" || menu.catalog?.status === "partial";
  const configured =
    !browsing && defaultSelection !== undefined && launchKey(defaultSelection) === key
      ? defaultSelection
      : undefined;
  const configuredRow =
    configured === undefined ? undefined : launchCatalogRow(configured, menu.all);
  // OpenCode, Antigravity and a configured ACP agent carry their model on the session rather than
  // a launch flag, so the picker offers catalog rows and remembers the ref instead.
  const chatCarriesModel =
    thinkingEnabled &&
    (browseSelection.kind === "opencode" ||
      browseSelection.kind === "antigravity" ||
      browseSelection.kind === "acp");
  const expectedRef = browsing ? undefined : chatCarriesModel ? selection.expectedModel : undefined;
  const modelSelectable = (model: (typeof menu.all)[number]): boolean =>
    chatCarriesModel ? true : catalogLaunchModel(browseSelection, model) !== undefined;
  const currentRow = browsing
    ? undefined
    : expectedRef === undefined
      ? chatCarriesModel
        ? undefined
        : launchCatalogRow(selection, menu.all)
      : menu.all.find(
          (model) => model.provider === expectedRef.provider && model.id === expectedRef.id,
        );
  const supportsThinking =
    browseSelection.kind === "pi" ||
    browseSelection.kind === "claude" ||
    browseSelection.kind === "antigravity" ||
    browseSelection.kind === "acp";
  const supportsVariants = browseSelection.kind === "opencode";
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
  const [highlight, setHighlight] = useState<string | null>(null);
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
  const unconfirmedCurrent =
    !menu.pickerLoading && chatCarriesModel && expectedRef !== undefined && !expectedKnown;
  const current = chatCarriesModel
    ? !browsing &&
      expectedRef !== undefined &&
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
    : !browsing
      ? launchCurrentModelRow(selection, menu.all, menu.models.map(modelKey), blocked)
      : undefined;
  const nativeChoice =
    browsing &&
    !blocked &&
    browseSelection.profile?.model == null &&
    (menu.models.length === 0 || menu.catalog?.status === "stale") &&
    menu.catalog !== undefined;
  // A profile's configured model is a center-column choice when the visible catalog has no row
  // for it; when the row exists it is that catalog row, marked Default, rather than a second raw-ID
  // entry. A pinned profile can never use the "Native defaults" row, which would launch its model.
  const browseConfiguredRow =
    browsing && catalogUsable ? launchCatalogRow(browseSelection, menu.models) : undefined;
  const browseDefault =
    browsing && browseSelection.profile?.model != null && browseConfiguredRow === undefined
      ? {
          key: CURRENT_ROW_KEY,
          name: browseSelection.profile.model,
          detail: CONFIGURED_DEFAULT,
          default: true,
          disabled: false,
        }
      : undefined;
  const models: PickerModel[] = [
    ...(current ? [current] : []),
    ...(browseDefault ? [browseDefault] : []),
    ...menu.models.map((model) => ({
      key: modelKey(model),
      name: displayName(model),
      provider: model.provider ?? undefined,
      searchText: model.id,
      // A failed refresh keeps the last known rows visible, but they are not fresh validation of
      // a choice; the configured/current row and an explicit Retry remain the safe paths.
      disabled:
        (blocked && !browsing) || !modelSelectable(model) || menu.catalog?.status === "stale",
      favorite: menu.favorite(model),
      current: currentRow === undefined ? false : modelKey(currentRow) === modelKey(model),
      default:
        (configuredRow !== undefined && modelKey(configuredRow) === modelKey(model)) ||
        (browseConfiguredRow !== undefined && modelKey(browseConfiguredRow) === modelKey(model)),
      levels: thinkingEnabled ? choiceValues(model) : undefined,
    })),
    ...(nativeChoice
      ? [
          {
            key: NATIVE_ROW_KEY,
            name: CONFIGURED_DEFAULT,
            detail: "Native defaults",
            disabled: false,
          },
        ]
      : []),
  ];
  const browse = (option: LaunchSelection) => {
    if (launchKey(option) === browsedKey) return;
    setHighlight(null);
    setBrowsedKey(launchKey(option));
  };
  const commit = (target: LaunchSelection, reason: "model" | "level" = "model") => {
    onChange(target, reason);
    onCommit(target);
  };
  const unavailableRemembered = (
    reported: {
      provider: string | null;
      id: string;
      name?: string;
      reasoningLevels?: string[] | undefined;
      variants?: string[] | undefined;
    },
    memory:
      | {
          model: ChatModelRef;
          level?: string | undefined;
          variant?: ChatVariantChoice | undefined;
        }
      | undefined,
  ): boolean => {
    if (memory === undefined) return false;
    const choice: ChatRememberedChoice = {
      level: memory.level ?? null,
      variant: memory.variant ?? null,
    };
    const selected = supportsVariants
      ? choice.variant === null
        ? undefined
        : variantChoiceKey(choice.variant)
      : (choice.level ?? undefined);
    if (choice.level === null && choice.variant === null) return false;
    if (selected !== undefined && choiceValues(reported).includes(selected)) return false;
    // Without an observer the shared picker keeps its existing retry behavior.
    if (onRememberedThinkingUnavailable === undefined) return false;
    onRememberedThinkingUnavailable({
      model: { provider: reported.provider, id: reported.id },
      name: reported.name?.trim() || reported.id,
      choice,
    });
    return true;
  };
  const selectedThinkingKey =
    browsing || selection.thinking === undefined
      ? undefined
      : supportsVariants
        ? selection.thinking.variant === undefined
          ? undefined
          : variantChoiceKey(selection.thinking.variant)
        : selection.thinking.level;
  const selectedThinkingUnavailable =
    thinkingEnabled &&
    catalogUsable &&
    currentRow !== undefined &&
    selectedThinkingKey !== undefined &&
    (supportsVariants || currentRow.reasoningLevels !== undefined) &&
    !choiceValues(currentRow).includes(selectedThinkingKey);
  const targetFor = (
    model: { provider: string | null; id: string },
    level: string | undefined,
  ): LaunchSelection => {
    const rememberedVariant =
      supportsVariants && level !== undefined
        ? {
            model: { provider: model.provider, id: model.id },
            variant: variantChoiceOf(level),
          }
        : undefined;
    const rememberedLevel =
      supportsThinking && level !== undefined
        ? {
            model: { provider: model.provider, id: model.id },
            level,
          }
        : undefined;
    return {
      ...browseSelection,
      // pi and Claude name the model on their launch flag, so the draft must carry it as well as
      // the expected ref; session-config agents keep the raw field empty and apply the ref live.
      model: catalogLaunchModel(browseSelection, model) ?? "",
      expectedModel: { provider: model.provider, id: model.id },
      thinking: rememberedVariant ?? rememberedLevel,
    };
  };
  return (
    <ModelPicker
      ref={ref}
      focus={focus}
      title={title}
      anchor={anchor}
      restoreFocus={restoreFocus}
      instances={instances}
      instance={browsedKey}
      onInstance={(next) => {
        const option = options.find((candidate) => launchKey(candidate) === next);
        if (option) browse(option);
      }}
      models={menu.pickerLoading ? [] : models}
      onModel={(model) => {
        if (model === NATIVE_ROW_KEY) {
          commit({ ...browseSelection, model: "", expectedModel: undefined, thinking: undefined });
          return;
        }
        if (model === CURRENT_ROW_KEY) {
          commit(
            browsing
              ? { ...browseSelection, expectedModel: undefined, thinking: undefined }
              : selection,
          );
          return;
        }
        const reported = menu.models.find((m) => modelKey(m) === model);
        if (reported === undefined) return;
        const memory = rememberedFor(reported);
        const unavailable = unavailableRemembered(reported, memory);
        const variant = (() => {
          if (!chatCarriesModel || !supportsVariants) return undefined;
          const offered = variantPickerKeys(reported.variants);
          const previewed =
            launchPreview?.key === modelKey(reported)
              ? variantChoiceOf(launchPreview.level)
              : undefined;
          return (
            previewed ??
            (unavailable
              ? undefined
              : memory?.variant !== undefined && offered.includes(variantChoiceKey(memory.variant)!)
                ? memory.variant
                : undefined)
          );
        })();
        if (chatCarriesModel) {
          if (browseSelection.kind === "opencode" && reported.provider === null) return;
          commit({
            ...browseSelection,
            model: "",
            expectedModel: { provider: reported.provider, id: reported.id },
            thinking:
              variant === undefined
                ? supportsThinking
                  ? (() => {
                      const level = unavailable
                        ? undefined
                        : launchPreview?.key === modelKey(reported)
                          ? launchPreview.level
                          : (memory?.level ?? undefined);
                      return level === undefined
                        ? undefined
                        : {
                            model: { provider: reported.provider, id: reported.id },
                            level,
                            remembered: true,
                          };
                    })()
                  : undefined
                : {
                    model: { provider: reported.provider, id: reported.id },
                    variant,
                    remembered: true,
                  },
          });
          return;
        }
        const value = catalogLaunchModel(browseSelection, reported);
        if (value === undefined) return;
        const level = unavailable
          ? null
          : launchPreview?.key === modelKey(reported)
            ? launchPreview.level
            : (memory?.level ?? null);
        commit({
          ...browseSelection,
          model: value,
          expectedModel:
            thinkingEnabled && (browseSelection.kind === "pi" || browseSelection.kind === "claude")
              ? { provider: reported.provider, id: reported.id }
              : undefined,
          thinking:
            level !== null && reported.reasoningLevels?.includes(level)
              ? {
                  model: { provider: reported.provider, id: reported.id },
                  level,
                  remembered: true,
                }
              : undefined,
        });
      }}
      previewLevel={launchPreview}
      onHighlightModel={setHighlight}
      levels={
        !browsing && thinkingEnabled && (supportsThinking || supportsVariants) && catalogUsable
          ? currentRow === undefined && chatCarriesModel
            ? []
            : choiceValues(currentRow)
          : undefined
      }
      levelTitle={supportsVariants ? "Variant" : "Thinking"}
      levelLabel={supportsVariants ? variantChoiceLabel : undefined}
      level={
        !browsing && selection.thinking?.variant !== undefined
          ? variantChoiceKey(selection.thinking.variant)
          : !browsing
            ? (selection.thinking?.level ??
              (supportsVariants ? currentVariantMemory : currentMemory?.level))
            : undefined
      }
      onLevel={
        !browsing &&
        thinkingEnabled &&
        (supportsThinking || supportsVariants) &&
        catalogUsable &&
        currentRow !== undefined &&
        choiceValues(currentRow).length > 0
          ? (level) => {
              // The draft carries the explicit choice; the composer records the preference.
              const model = { provider: currentRow.provider, id: currentRow.id };
              commit(
                {
                  ...selection,
                  thinking: supportsVariants
                    ? { model, variant: variantChoiceOf(level) }
                    : { model, level },
                },
                "level",
              );
            }
          : undefined
      }
      onModelLevel={
        thinkingEnabled && (supportsThinking || supportsVariants) && catalogUsable
          ? (modelKeyValue, level) => {
              const reported = menu.models.find(
                (model) => modelKey(model) === modelKeyValue && !blocked,
              );
              if (reported === undefined) return;
              commit(targetFor(reported, level));
            }
          : undefined
      }
      error={error}
      busy={busy}
      checking={menu.refreshing}
      onRefresh={menu.refreshInventory}
      refreshHint={menu.refreshHint}
      partial={menu.partial}
      loading={menu.pickerLoading}
      modelStatus={menu.pickerStatus ?? (unconfirmedCurrent ? CHAT_MODEL_UNCONFIRMED : undefined)}
      onRetryStatus={
        menu.pickerRetry ?? (unconfirmedCurrent && !menu.pickerStatus ? menu.refresh : undefined)
      }
      reasoningStatus={
        !thinkingEnabled
          ? "Thinking or a variant cannot be selected before launch for this agent."
          : !catalogUsable
            ? supportsVariants
              ? "Variants have not been confirmed."
              : "Reasoning levels have not been confirmed."
            : selectedThinkingUnavailable
              ? supportsVariants
                ? "The selected variant is no longer available. Choose another variant."
                : "The selected thinking level is no longer available. Choose another level."
              : undefined
      }
      footer={footer}
      onQuickChoice={(index) => {
        // The shortcut is the same catalog browse as the rail, never a launch.
        const native = options.filter((option) => option.profile === null)[index];
        if (native) browse(native);
      }}
      onClose={onClose}
    />
  );
}
