import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Popover } from "@base-ui/react/popover";
import { Toolbar } from "@base-ui/react/toolbar";
import { safePolygon } from "@floating-ui/react";
import { CheckIcon, ChevronRightIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useEnterGuard } from "../hooks/use-enter-guard.ts";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  useImperativeHandle,
  useSyncExternalStore,
  type CSSProperties,
  type Dispatch,
  type Ref,
  type RefObject,
  type SetStateAction,
} from "react";
import type { AgentKind } from "@corral/protocol/rpc";
import { AgentIcon } from "./agent-icon.tsx";
import { Button, railButtonClass } from "./button.tsx";
import { Hint, HintGroup } from "./hint.tsx";
import { Icon } from "./icon.tsx";
import { IconButton } from "./icon-button.tsx";
import { focusable } from "./focus-return.ts";
import { TaskDialog } from "./task-dialog.tsx";
import { Dialog, DialogContent, DialogTitle } from "./dialog.tsx";
import { useTruncatedText } from "./truncated-text.tsx";

// The fit-content reasoning card is capped here; the dialog reserves this same width plus the gap,
// viewport inset and slack on both sides, so placement never depends on a measured JS width.
const LEVELS_PANEL_MAX_WIDTH = "13rem";
const LEVELS_PANEL_GAP = 8;
const LEVELS_PANEL_INSET = 8;
const LEVELS_PANEL_SLACK = 16;
const LEVELS_PANEL_VARS = {
  "--model-picker-levels-width": LEVELS_PANEL_MAX_WIDTH,
  "--model-picker-levels-gap": `${LEVELS_PANEL_GAP}px`,
  "--model-picker-levels-inset": `${LEVELS_PANEL_INSET}px`,
  "--model-picker-levels-slack": `${LEVELS_PANEL_SLACK}px`,
} as CSSProperties;

type SafePolygonContext = Parameters<ReturnType<typeof safePolygon>>[0];

export interface PickerInstance {
  key: string;
  kind: AgentKind;
  name: string;
  badge?: string | undefined;
  /** Cannot be chosen in this context; `hint` says why when hovered or focused. */
  disabled?: boolean | undefined;
  hint?: string | undefined;
}

export function profileInitials(name: string) {
  const words = name.trim().split(/[\s_-]+/);
  return (words.length === 1 ? Array.from(name.trim()) : words.map((word) => Array.from(word)[0]))
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

function InstanceIcon({ source }: { source: Pick<PickerInstance, "kind" | "badge"> }) {
  return (
    <span className="model-picker-instance-icon">
      <AgentIcon kind={source.kind} />
      {source.badge && (
        <span aria-hidden="true" className="model-picker-badge">
          {source.badge}
        </span>
      )}
    </span>
  );
}

export interface PickerModel {
  key: string;
  source?: Pick<PickerInstance, "name" | "kind" | "badge">;
  /** The one visible label: a trimmed display name, or the id when there is none. */
  name: string;
  provider?: string | undefined;
  /** Human-readable provider name from the catalog; the provider slug is the fallback. */
  providerName?: string | undefined;
  /** A refusal or state reason, shown beside the label only on a row that cannot be chosen. */
  detail?: string | undefined;
  /** The model id and any other identity text search must still match without rendering it. */
  searchText?: string | undefined;
  current?: boolean | undefined;
  /** The configured default for this instance, marked in the model column. */
  default?: boolean | undefined;
  favorite?: boolean | undefined;
  disabled?: boolean | undefined;
  /** Reported capabilities for this model, when known. */
  levels?: readonly string[] | undefined;
  /** Overrides the picker-level column heading and value labels for a cross-agent row. */
  levelTitle?: string | undefined;
  levelLabel?: ((value: string) => string) | undefined;
}

/** One virtualized row: a provider heading or a model. Headings keep their own height. */
type PickerRow =
  | { type: "group"; key: string; provider: string; label: string }
  | { type: "model"; key: string; model: PickerModel; index: number };

const NO_LEVELS: readonly string[] = [];
const SKELETON_ROWS = [0, 1, 2];

function ColdCatalogStatus() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 180);
    return () => window.clearTimeout(timer);
  }, []);
  return visible ? (
    <div className="model-picker-list-status" role="status">
      Loading models…
    </div>
  ) : null;
}

function Name({ name, className }: { name: string; className?: string | undefined }) {
  const { observe, clipped } = useTruncatedText(name);
  return (
    <Hint content={clipped ? name : undefined}>
      <span ref={observe} className={className ?? "min-w-0 flex-1 truncate"}>
        {name}
      </span>
    </Hint>
  );
}

interface RowSelectionStore {
  subscribe(key: string, listener: () => void): () => void;
  isSelected(key: string): boolean;
  setSelected(key: string | null): void;
}

/** Only the two rows whose selected state changes re-render on highlight changes. */
function createRowSelectionStore(initial: string | null): RowSelectionStore {
  let current = initial;
  const listeners = new Map<string, Set<() => void>>();
  return {
    subscribe(key, listener) {
      let group = listeners.get(key);
      if (group === undefined) {
        group = new Set();
        listeners.set(key, group);
      }
      group.add(listener);
      return () => {
        group.delete(listener);
        if (group.size === 0) listeners.delete(key);
      };
    },
    isSelected(key) {
      return key === current;
    },
    setSelected(key) {
      if (key === current) return;
      const previous = current;
      current = key;
      for (const changed of [previous, key]) {
        if (changed === null) continue;
        for (const listener of listeners.get(changed) ?? []) listener();
      }
    },
  };
}

interface PickerRowLatest {
  busy: boolean;
  onModel: (key: string) => void;
  onFavorite: ((key: string) => void) | undefined;
  setHighlight: (key: string | null) => void;
  openLevelsAndFocus: () => boolean;
  rowHasLevelContent: (model: PickerModel | undefined) => boolean;
  visible: readonly PickerModel[];
  favorites: boolean;
  globalSearch: boolean;
  highlight: string | null;
  levelPanelTrigger: "hover" | "keyboard" | null;
  levelPanelOpen: boolean;
}

interface PickerOptionRowProps {
  item: Extract<PickerRow, { type: "model" }>;
  id: string;
  combined: boolean;
  busy: boolean;
  favoriteControl: boolean;
  level: string | null | undefined;
  levelLabel: ((value: string) => string) | undefined;
  levelsLength: number;
  itemCount: number;
  selection: RowSelectionStore;
  latestRef: RefObject<PickerRowLatest>;
  searchRef: RefObject<HTMLInputElement | null>;
  suppressedRowMove: RefObject<MouseEvent | null>;
  recordRowPointer: (x: number, y: number) => void;
  clearFocusLevelOnOpen: () => void;
  setLevelPanelTrigger: Dispatch<SetStateAction<"hover" | "keyboard" | null>>;
  stopSafeTravel: () => void;
  startSafeTravel: (leaveEvent: MouseEvent, rowKey: string) => void;
  getRowRef: (key: string) => (node: HTMLDivElement | null) => void;
}

function PickerOptionRow({
  item,
  id,
  combined,
  busy,
  favoriteControl,
  level,
  levelLabel,
  levelsLength,
  itemCount,
  selection,
  latestRef,
  searchRef,
  suppressedRowMove,
  recordRowPointer,
  clearFocusLevelOnOpen,
  setLevelPanelTrigger,
  stopSafeTravel,
  startSafeTravel,
  getRowRef,
}: PickerOptionRowProps) {
  const { model } = item;
  const selected = useSyncExternalStore(
    useCallback((listener) => selection.subscribe(model.key, listener), [selection, model.key]),
    () => selection.isSelected(model.key),
  );
  return (
    <div
      ref={getRowRef(model.key)}
      id={`${id}-model-${item.index}`}
      role="option"
      aria-selected={selected}
      aria-posinset={item.index + 1}
      aria-setsize={itemCount}
      aria-disabled={busy || !!model.disabled}
      aria-label={[
        model.name,
        model.source?.name,
        model.providerName ?? model.provider,
        model.detail,
        model.default ? "Default" : null,
        model.favorite ? "Favorite" : null,
      ]
        .filter(Boolean)
        .join(" · ")}
      aria-current={model.current ? "true" : undefined}
      className="model-picker-option"
      data-active={selected || undefined}
      data-favorite-control={favoriteControl || undefined}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight" || latestRef.current.busy) return;
        if (latestRef.current.openLevelsAndFocus()) event.preventDefault();
      }}
      onMouseLeave={(event) => {
        const latest = latestRef.current;
        if (latest.levelPanelTrigger !== "hover" || !latest.levelPanelOpen) return;
        if (latest.highlight !== model.key) return;
        if (!latest.rowHasLevelContent(model)) return;
        startSafeTravel(event.nativeEvent, model.key);
      }}
      onMouseMove={(event) => {
        if (suppressedRowMove.current === event.nativeEvent) return;
        recordRowPointer(event.clientX, event.clientY);
        if (document.activeElement !== searchRef.current) {
          searchRef.current?.focus({ preventScroll: true });
        }
        const latest = latestRef.current;
        stopSafeTravel();
        if (
          latest.highlight !== model.key ||
          !latest.rowHasLevelContent(model) ||
          latest.levelPanelTrigger !== "keyboard" ||
          !latest.levelPanelOpen
        ) {
          clearFocusLevelOnOpen();
        }
        if (latest.highlight !== model.key) latest.setHighlight(model.key);
        if (latest.rowHasLevelContent(model)) {
          setLevelPanelTrigger((current) => {
            if (current === null) {
              clearFocusLevelOnOpen();
              return "hover";
            }
            return current;
          });
        } else {
          setLevelPanelTrigger((current) => (current !== null ? null : current));
        }
      }}
      onClick={() => {
        const latest = latestRef.current;
        if (!latest.busy && !model.disabled) latest.onModel(model.key);
      }}
    >
      <span className="model-picker-check">
        {model.current && <CheckIcon aria-hidden="true" className="model-picker-check-icon" />}
      </span>
      {combined && model.source && (
        <Hint content={model.source.name}>
          <span className="inline-flex">
            <InstanceIcon source={model.source} />
          </span>
        </Hint>
      )}
      <div className="model-picker-option-main">
        <Name name={model.name} className="model-picker-option-name" />
        {combined && model.provider && (
          <span className="model-picker-option-provider">
            {model.providerName ?? model.provider}
          </span>
        )}
        {model.detail && model.disabled && (
          <Name name={model.detail} className="model-picker-option-detail" />
        )}
      </div>
      <div className="model-picker-option-tail">
        {model.default && <span className="visual-marker">Default</span>}
        {favoriteControl ? (
          <Hint content={model.favorite ? "Remove from favorites" : "Add to favorites"}>
            <Button
              className="order-last cursor-pointer hover:bg-layer-03 dark:hover:bg-layer-03"
              variant="ghost"
              size="icon-xs"
              aria-label={`Favorite ${[model.name, model.source?.name, model.providerName ?? model.provider].filter(Boolean).join(" · ")}`}
              aria-pressed={!!model.favorite}
              tabIndex={selected ? 0 : -1}
              disabled={busy || model.disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                const latest = latestRef.current;
                if (latest.favorites && !latest.globalSearch && model.favorite) {
                  latest.setHighlight(
                    latest.visible[item.index + 1]?.key ??
                      latest.visible[item.index - 1]?.key ??
                      null,
                  );
                  searchRef.current?.focus();
                } else latest.setHighlight(model.key);
                latest.onFavorite?.(model.key);
              }}
            >
              <Icon
                name={model.favorite ? "starred" : "star"}
                size="chrome"
                className={model.favorite ? "text-status-blocked" : "text-faint"}
              />
            </Button>
          </Hint>
        ) : (
          model.favorite && (
            <span aria-hidden="true" className="model-picker-star">
              ★
            </span>
          )
        )}
        {selected && (model.current ? levelsLength > 0 : (model.levels?.length ?? 0) > 0) && (
          <>
            {model.current && level && (
              <span className="model-picker-option-level">
                {(model.levelLabel ?? levelLabel)?.(level) ?? level}
              </span>
            )}
            <ChevronRightIcon
              aria-hidden="true"
              className="model-picker-check-icon model-picker-arrow"
            />
          </>
        )}
      </div>
    </div>
  );
}

function rootFontSizePx() {
  if (typeof document === "undefined") return 16;
  const parsed = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
}

/** One compact control, whether the chosen model came from config or a running driver. */
export function ModelPickerButton({
  kind,
  label,
  staged,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "children"> & {
  kind: AgentKind;
  label: string;
  /** Next-turn provider/model switch staged on this picker, with an inline cancel action. */
  staged?:
    | {
        kind: AgentKind;
        label: string;
        tooltip?: string | undefined;
        onCancel?: (() => void) | undefined;
      }
    | null
    | undefined;
}) {
  if (staged == null) {
    return (
      <Button variant="ghost" size="sm" layout="model" {...props}>
        <AgentIcon kind={kind} size="chrome" />
        <Name name={label} />
      </Button>
    );
  }
  const stagedHint = staged.tooltip ?? `Next turn: ${staged.label}`;
  return (
    <span className="inline-flex min-w-0 items-center gap-0.5 rounded-md bg-layer-02/70 pr-0.5">
      <Hint content={stagedHint}>
        <Button
          variant="ghost"
          size="sm"
          layout="model"
          {...props}
          aria-label={`Next turn: ${staged.label}`}
        >
          <AgentIcon kind={staged.kind} size="chrome" />
          <span className="shrink-0 text-xs font-medium text-muted-foreground">Next turn</span>
          <Name name={staged.label} />
        </Button>
      </Hint>
      {staged.onCancel !== undefined && (
        <IconButton
          label="Cancel provider switch"
          icon="close"
          size="icon-micro"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            staged.onCancel?.();
          }}
        />
      )}
    </span>
  );
}

export interface ModelPickerProps {
  title: string;
  anchor?: RefObject<HTMLElement | null> | undefined;
  instances: readonly RailItem[];
  instance: string;
  onInstance: (key: string) => void;
  models: readonly PickerModel[];
  searchModels?: readonly PickerModel[];
  onFavorite?: (key: string) => void;
  /** Reports the search query so the host can load the remaining catalogs on demand. */
  onSearch?: ((query: string) => void) | undefined;
  onModel: (key: string) => void;
  levels?: readonly string[] | undefined;
  level?: string | null | undefined;
  /** What the level column is for: thinking levels, or OpenCode variants. */
  levelTitle?: string | undefined;
  /** How one level value is shown; the value itself is never rewritten. */
  levelLabel?: ((value: string) => string) | undefined;
  onLevel?: ((level: string) => void) | undefined;
  /** Atomically select a different candidate and one of its reported levels. */
  onModelLevel?: ((key: string, level: string) => void) | undefined;
  /**
   * The remembered level a plain click on the highlighted candidate would request. It is a
   * preview, not the confirmed choice: the level row keeps its unpressed state and only gains a
   * marker, and the caller omits the level from the actual click to let the server apply it.
   */
  previewLevel?: { key: string; level: string } | null | undefined;
  /** Reports the highlighted model, including the current one, when that key changes. */
  onHighlightModel?: ((key: string | null) => void) | undefined;
  /** The chosen model's levels have not been reported yet; the column shows skeletons. */
  levelsPending?: boolean | undefined;
  /** The catalog or shared preferences are still loading; the body is busy. */
  loading?: boolean | undefined;
  checking?: boolean;
  onRefresh?: (() => void) | undefined;
  refreshHint?: string | undefined;
  partial?: boolean;
  /** A catalog failure or unsupported discovery, shown in the model list. */
  modelStatus?: string | undefined;
  /** Reloads the thing `modelStatus` reports, in place; the list, choice and dialog stay. */
  onRetryStatus?: (() => void) | undefined;
  /** Reloads a live model catalog whose status this picker reports instead. */
  onRetryModels?: (() => void) | undefined;
  /** Why the level or variant the user just activated was refused, shown in that column. */
  levelError?: string | undefined;
  /** The option currently being applied, so its pending state stays at the option. */
  pendingLevel?: string | undefined;
  /** Why reasoning cannot be selected in this context. */
  reasoningStatus?: string | undefined;
  error?: string | undefined;
  busy?: boolean | undefined;
  /** A stable bar under the columns: the new-launch view choice and its local recovery. */
  footer?: React.ReactNode;
  focus?: "instance" | "search" | "thinking" | undefined;
  onQuickChoice?: ((index: number) => void) | undefined;
  restoreFocus?: "dialog" | "anchor" | "composer" | undefined;
  /** The return target when this picker renders as its own dialog, e.g. nested in another dialog. */
  finalFocus?: React.ComponentProps<typeof TaskDialog>["finalFocus"];
  onClose: () => void;
}

export type RailItem = PickerInstance | (Omit<PickerInstance, "kind"> & { kind: "favorites" });

/** The composer field that owns the picker's button, without searching the whole document. */
function composerNear(anchor: HTMLElement | null): HTMLElement | null {
  for (let node = anchor?.parentElement ?? null; node !== null; node = node.parentElement) {
    const field = node.querySelector<HTMLElement>(
      'textarea[aria-label="Message"], [contenteditable="true"][aria-label="Message"], textarea[aria-label="Prompt"], [contenteditable="true"][aria-label="Prompt"]',
    );
    if (field !== null) return field;
  }
  return null;
}

/** One modal regardless of whether the opener has an anchor. */
export interface ModelPickerHandle {
  /** Closes through the exit animation, so a caller's confirmed choice does not vanish the card. */
  close: () => void;
}

export function ModelPicker({
  title,
  anchor,
  onClose,
  ref,
  ...props
}: ModelPickerProps & { ref?: Ref<ModelPickerHandle> | undefined }) {
  const search = useRef<HTMLInputElement>(null);
  const instance = useRef<HTMLDivElement>(null);
  const thinking = useRef<HTMLButtonElement>(null);
  // The control that had the keyboard before the picker took it. Read once, at the open: the
  // anchor below is the picker's own button, and a chord-opened picker has only this fallback.
  const opener = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null,
  );
  const [query, setQuery] = useState("");
  const [dialogEl, setDialogEl] = useState<HTMLDivElement | null>(null);
  // The host unmounts the picker when the choice lands. Holding the dialog open until Base UI has
  // played its exit transition keeps that unmount after the animation instead of on the click.
  const [open, setOpen] = useState(true);
  const close = useCallback(() => setOpen(false), []);
  useImperativeHandle(ref, () => ({ close }), [close]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !props.busy) setOpen(false);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        ref={setDialogEl}
        className="model-picker-dialog visual-dialog-anchored"
        padding="none"
        style={LEVELS_PANEL_VARS}
        showCloseButton={false}
        initialFocus={
          props.focus === "instance" ? instance : props.focus === "thinking" ? thinking : search
        }
        finalFocus={
          props.finalFocus ??
          (() =>
            props.restoreFocus === "composer"
              ? (focusable(composerNear(anchor?.current ?? opener.current)) ??
                focusable(opener.current))
              : (focusable(anchor?.current) ?? focusable(opener.current)))
        }
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <PickerContent
          {...props}
          title={title}
          onClose={onClose}
          onDismiss={close}
          closing={!open}
          dialogEl={dialogEl}
          searchRef={search}
          instanceRef={instance}
          thinkingRef={thinking}
          query={query}
          onQuery={setQuery}
        />
      </DialogContent>
    </Dialog>
  );
}

function PickerContent({
  instances,
  instance,
  onInstance,
  models,
  searchModels,
  onFavorite,
  onSearch,
  onModel,
  levels = NO_LEVELS,
  level,
  levelTitle = "Thinking",
  levelLabel,
  onLevel,
  onModelLevel,
  previewLevel,
  onHighlightModel,
  levelsPending,
  loading,
  checking,
  onRefresh,
  refreshHint,
  partial,
  modelStatus,
  onRetryStatus,
  onRetryModels,
  levelError,
  pendingLevel,
  reasoningStatus,
  error,
  busy,
  footer,
  onQuickChoice,
  focus,
  onDismiss,
  closing,
  dialogEl,
  searchRef,
  instanceRef,
  thinkingRef,
  query,
  onQuery,
}: ModelPickerProps & {
  query: string;
  onQuery: (query: string) => void;
  /** Closes through the exit animation; the host unmounts only after that ends. */
  onDismiss: () => void;
  /** The exit animation is running, so the reasoning popover closes immediately with the card. */
  closing: boolean;
  /** Mounted dialog element used as the external reasoning card's anchor. */
  dialogEl: HTMLDivElement | null;
  searchRef: RefObject<HTMLInputElement | null>;
  instanceRef: RefObject<HTMLDivElement | null>;
  thinkingRef: RefObject<HTMLButtonElement | null>;
}) {
  const guard = useEnterGuard();
  const modelList = useRef<LegendListRef>(null);
  const instanceList = useRef<HTMLDivElement>(null);
  const levelsRoot = useRef<HTMLDivElement>(null);
  const levelsPanel = useRef<HTMLDivElement>(null);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const rowRefCallbacks = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const busyRef = useRef(!!busy);
  const selectedKeyRef = useRef<string | null>(null);
  const focusLevelOnOpen = useRef(focus === "thinking");
  const safeTravel = useRef<{ stop: () => void } | null>(null);
  const suppressedRowMove = useRef<MouseEvent | null>(null);
  const rowPointer = useRef<{ x: number; y: number } | null>(null);
  const wantedLevel = useRef<string | undefined>(undefined);
  const id = useId();
  const instanceIndex = instances.findIndex((item) => item.key === instance);
  const tabStop = instanceIndex >= 0 ? instance : instances[0]?.key;
  useEffect(() => {
    if (instanceIndex < 0) return;
    const radio = document.getElementById(`${id}-instance-${instanceIndex}`);
    if (radio instanceof HTMLElement) radio.scrollIntoView({ block: "nearest" });
  }, [id, instanceIndex]);
  // Arrow keys move the selection, so focus follows immediately in the non-virtualized rail.
  const focusInstance = useRef<string | null>(null);
  useEffect(() => {
    if (focusInstance.current !== instance) return;
    const index = instances.findIndex((item) => item.key === instance);
    if (index < 0) return;
    const radio = document.getElementById(`${id}-instance-${index}`);
    if (radio instanceof HTMLButtonElement) {
      focusInstance.current = null;
      radio.scrollIntoView({ block: "nearest" });
      radio.focus();
    }
  }, [id, instance, instances]);
  // A rail activation loads another instance's catalog. Keeping the highlight together with the
  // instance it belongs to means a row key from the previous list cannot select an unrelated
  // model in the new one.
  const [highlightState, setHighlightState] = useState<{ instance: string; key: string | null }>({
    instance,
    key: null,
  });
  const highlight = highlightState.instance === instance ? highlightState.key : null;
  const setHighlight = useCallback(
    (key: string | null) =>
      setHighlightState((current) =>
        current.instance === instance && current.key === key ? current : { instance, key },
      ),
    [instance],
  );
  // The external reasoning card stays closed until hover or explicit ArrowRight (unless the
  // picker was opened directly for reasoning), preventing unwanted auto-open on mount.
  const [levelPanelTrigger, setLevelPanelTrigger] = useState<"hover" | "keyboard" | null>(
    focus === "thinking" ? "keyboard" : null,
  );
  const levelMenuOpen = levelPanelTrigger !== null;
  const stopSafeTravel = useCallback(() => {
    safeTravel.current?.stop();
    safeTravel.current = null;
    suppressedRowMove.current = null;
  }, []);
  const closeHoverPanel = useCallback(() => {
    if (busyRef.current) return;
    if (levelsRoot.current?.contains(document.activeElement)) {
      searchRef.current?.focus({ preventScroll: true });
    }
    focusLevelOnOpen.current = false;
    setLevelPanelTrigger((current) => (current === "hover" ? null : current));
  }, [searchRef]);
  // A hover-opened card stays open while the pointer travels toward it through the floating-ui safe
  // polygon; landing on another row hands control back to that row instead of closing the card.
  const startSafeTravel = useCallback(
    (leaveEvent: MouseEvent, rowKey: string) => {
      stopSafeTravel();
      const rowEl = rowElements.current.get(rowKey);
      const panelEl = levelsPanel.current;
      if (!rowEl || !panelEl) return;
      let active = true;
      let currentEvent: MouseEvent | null = null;
      let handler: ((event: MouseEvent) => void) | null = null;
      const stop = () => {
        if (!active) return;
        active = false;
        if (handler) document.removeEventListener("mousemove", handler, true);
        if (safeTravel.current?.stop === stop) safeTravel.current = null;
      };
      const onClose = () => {
        if (!active) return;
        const event = currentEvent;
        const target = event?.target;
        const element = target instanceof Element ? target : null;
        if (element?.closest(".model-picker-option")) {
          stop();
          suppressedRowMove.current = null;
          return;
        }
        if (element?.closest(".visual-search-band, .model-picker-rail")) {
          stop();
          closeHoverPanel();
          return;
        }
        // Leaving the card diagonally through headings, list padding or the gap is transit, not a
        // dismissal: keep the card and the listener active until a row or an exit area is reached.
        if (element?.closest(".model-picker-dialog, .model-picker-levels-popover")) return;
        if (event) {
          const panelRect = panelEl.getBoundingClientRect();
          const dialogRect = dialogEl?.getBoundingClientRect();
          const left = Math.min(dialogRect?.left ?? panelRect.left, panelRect.left) - 8;
          const right = Math.max(dialogRect?.right ?? panelRect.right, panelRect.right) + 8;
          const top = Math.min(dialogRect?.top ?? panelRect.top, panelRect.top) - 8;
          const bottom = Math.max(dialogRect?.bottom ?? panelRect.bottom, panelRect.bottom) + 8;
          if (
            event.clientX >= left &&
            event.clientX <= right &&
            event.clientY >= top &&
            event.clientY <= bottom
          ) {
            return;
          }
        }
        stop();
        closeHoverPanel();
      };
      const rowRect = rowEl.getBoundingClientRect();
      const panelRect = panelEl.getBoundingClientRect();
      const placement =
        panelRect.left >= rowRect.right - 1
          ? "right"
          : panelRect.top >= rowRect.bottom - 1
            ? "bottom"
            : panelRect.bottom <= rowRect.top + 1
              ? "top"
              : "left";
      // The last pointer position over the row is the polygon origin: React's synthetic mouseleave
      // event carries the related target's coordinates, which would place the origin on the new row.
      const origin = rowPointer.current ?? {
        x: leaveEvent.clientX,
        y: leaveEvent.clientY,
      };
      // safePolygon only reads x, y, placement, elements and onClose at runtime; the public type
      // describes the full floating-ui context it normally receives from useHover.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- subset accepted by safePolygon at runtime
      const context = {
        x: origin.x,
        y: origin.y,
        placement,
        elements: { domReference: rowEl, floating: panelEl },
        onClose,
      } as unknown as SafePolygonContext;
      const handleClose = safePolygon({ buffer: 4, requireIntent: false })(context);
      handler = (event) => {
        if (!active) return;
        if (!rowEl.isConnected || !panelEl.isConnected) {
          active = false;
          if (handler) document.removeEventListener("mousemove", handler, true);
          if (safeTravel.current?.stop === stop) safeTravel.current = null;
          closeHoverPanel();
          return;
        }
        const target = event.target;
        const overList = target instanceof Element && target.closest(".model-picker-list") !== null;
        // A steep down/up diagonal can leave the floating-ui triangle immediately while still
        // heading right toward the card. Keep the active row while the pointer keeps progressing
        // right across other rows/headings; vertical/left movement hands control back to the row.
        if (overList && event.movementX > 0) {
          suppressedRowMove.current = event;
          window.setTimeout(() => {
            if (suppressedRowMove.current === event) suppressedRowMove.current = null;
          }, 0);
          return;
        }
        currentEvent = event;
        suppressedRowMove.current = event;
        handleClose(event);
        currentEvent = null;
        window.setTimeout(() => {
          if (suppressedRowMove.current === event) suppressedRowMove.current = null;
        }, 0);
      };
      const travel = { stop };
      safeTravel.current = travel;
      document.addEventListener("mousemove", handler, true);
    },
    [closeHoverPanel, dialogEl, stopSafeTravel],
  );
  useEffect(() => stopSafeTravel, [stopSafeTravel]);
  const trimmedQuery = query.trim().toLowerCase();
  const terms = useMemo(() => trimmedQuery.split(/\s+/).filter(Boolean), [trimmedQuery]);
  const globalSearch = terms.length > 0 && searchModels !== undefined;
  const favorites = instances[instanceIndex]?.kind === "favorites";
  const combined = globalSearch || favorites;
  const filterModels = useCallback(
    (rawQuery: string) => {
      const nextTrimmed = rawQuery.trim().toLowerCase();
      const nextTerms = nextTrimmed.split(/\s+/).filter(Boolean);
      const nextGlobal = nextTerms.length > 0 && searchModels !== undefined;
      const source = nextGlobal ? searchModels : models;
      if (nextTerms.length === 0) return source;
      const filtered = source.filter((model) => {
        const text =
          `${model.name} ${model.source?.name ?? ""} ${model.provider ?? ""} ${model.providerName ?? ""} ${model.detail ?? ""} ${model.searchText ?? ""}`.toLowerCase();
        return nextTerms.every((term) => text.includes(term));
      });
      if (nextGlobal) {
        const firstTerm = nextTerms[0]!;
        const ranked = filtered.map((model, index) => {
          const name = model.name.toLowerCase();
          return {
            model,
            score:
              (name === nextTrimmed ? 4 : name.startsWith(firstTerm) ? 2 : 0) +
              Number(!!model.favorite),
            index,
          };
        });
        ranked.sort((a, b) => b.score - a.score || a.index - b.index);
        return ranked.map((entry) => entry.model);
      }
      return filtered;
    },
    [searchModels, models],
  );
  const visible = useMemo(() => filterModels(query), [filterModels, query]);
  // Provider headings are rows of their own, so a heading and a model never share one height.
  const { rows, stickyHeaderIndices } = useMemo(() => {
    const built: PickerRow[] = [];
    const sticky: number[] = [];
    visible.forEach((model, index) => {
      // Favorites are ordered ahead of the provider groups, so one provider can head more than one
      // run. The run's first model index keeps each heading key distinct.
      if (!combined && model.provider && model.provider !== visible[index - 1]?.provider) {
        sticky.push(built.length);
        built.push({
          type: "group",
          key: `group:${model.provider}:${index}`,
          provider: model.provider,
          label: model.providerName ?? model.provider,
        });
      }
      built.push({ type: "model", key: `model:${model.key}`, model, index });
    });
    return { rows: built, stickyHeaderIndices: sticky };
  }, [visible, combined]);
  const active = useMemo(
    () => (highlight === null ? -1 : visible.findIndex((model) => model.key === highlight)),
    [visible, highlight],
  );
  const selected =
    highlight !== null
      ? visible[active]
      : (visible.find((model) => model.current) ?? visible.find((model) => !model.disabled));
  const activeLevelTitle = selected?.levelTitle ?? levelTitle;
  const activeLevelLabel = selected?.levelLabel ?? levelLabel;
  const selectedLevels = selected?.current ? levels : (selected?.levels ?? NO_LEVELS);
  const pendingLevels = !!levelsPending && !!selected?.current;
  const canChangeLevel = !!selected?.current;
  const canChooseCandidateLevel =
    !!selected && !selected.current && !selected.disabled && !!onModelLevel;
  const previewedLevel =
    canChooseCandidateLevel &&
    previewLevel?.key === selected?.key &&
    selectedLevels.includes(previewLevel.level)
      ? previewLevel.level
      : undefined;
  const selectedIndex = selected ? visible.indexOf(selected) : -1;
  // Scroll the committed model into view only when it is genuinely outside the visible range,
  // so rows 0–1 never open half-sliced under the sticky provider heading. The layout effect runs
  // before the first paint, so opening lands at the committed model without a visible correction.
  const initialScroll = useRef(false);
  useLayoutEffect(() => {
    if (initialScroll.current || selectedIndex < 0 || modelList.current === null) return;
    if (!selected?.current) return;
    const row = rows.findIndex((item) => item.type === "model" && item.index === selectedIndex);
    if (row < 0) return;
    initialScroll.current = true;
    if (row <= 1) return;
    const scroller = modelList.current.getScrollableNode();
    const rowEl = document.getElementById(`${id}-model-${selectedIndex}`);
    if (scroller !== null && rowEl !== null) {
      const listRect = scroller.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      const stickyOffset = combined ? 0 : 24;
      if (rowRect.top >= listRect.top + stickyOffset && rowRect.bottom <= listRect.bottom) return;
    }
    void modelList.current.scrollToIndex({
      index: row,
      animated: false,
      viewOffset: combined ? 0 : 24,
    });
  }, [selectedIndex, selected, rows, id, combined]);
  // The caller resolves a candidate's remembered level from the highlighted row. Report the key
  // only when it changes, so a re-render with the same row does not repeat a targeted read.
  const reportedHighlight = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const key = selected?.key ?? null;
    if (reportedHighlight.current === key) return;
    reportedHighlight.current = key;
    onHighlightModel?.(key);
  });
  // Loading, a catalog failure and an empty result read differently; a failed load keeps Retry
  // next to its own sentence instead of looking like "no models" or waiting forever.
  const noModels = terms.length
    ? "No models match your search."
    : favorites
      ? "No favorites yet"
      : "No models found.";
  // An empty result is list content and starts where the first row would. The bottom strip stays
  // for load failures and partial catalogs that explain themselves and carry Retry.
  const emptyMessage =
    visible.length === 0 &&
    error === undefined &&
    !(loading && models.length === 0) &&
    (modelStatus === undefined || models.length > 0)
      ? noModels
      : undefined;
  const listStatus = error ?? (loading ? undefined : modelStatus);
  // The same sentence in the list status and the reasons column reads as two problems; the list
  // status already carries it when both name the same failure.
  const levelStatus = reasoningStatus === modelStatus ? undefined : reasoningStatus;
  const rowHasLevelContent = (model: PickerModel | undefined) => {
    if (model === undefined) return false;
    const modelLevels = model.current ? levels : (model.levels ?? NO_LEVELS);
    return (
      modelLevels.length > 0 ||
      (!!levelsPending && !!model.current) ||
      levelStatus !== undefined ||
      levelError !== undefined ||
      (focus === "thinking" && !!model.current)
    );
  };
  const selectedKey = selected?.key ?? null;
  const [selectionStore] = useState(() => createRowSelectionStore(selectedKey));
  useLayoutEffect(() => {
    selectionStore.setSelected(selectedKey);
  }, [selectionStore, selectedKey]);
  const [rowNodeState, setRowNodeState] = useState<{ key: string; node: HTMLDivElement } | null>(
    null,
  );
  const rowNode = rowNodeState?.key === selectedKey ? rowNodeState.node : null;
  useLayoutEffect(() => {
    selectedKeyRef.current = selectedKey;
    const mounted = selectedKey ? (rowElements.current.get(selectedKey) ?? null) : null;
    setRowNodeState((current) => {
      if (!selectedKey || !mounted) return current === null ? current : null;
      if (current?.key === selectedKey && current.node === mounted) return current;
      return { key: selectedKey, node: mounted };
    });
  }, [selectedKey]);
  const getRowRef = useCallback((key: string) => {
    let callback = rowRefCallbacks.current.get(key);
    if (!callback) {
      callback = (node: HTMLDivElement | null) => {
        if (node) rowElements.current.set(key, node);
        else {
          rowElements.current.delete(key);
          rowRefCallbacks.current.delete(key);
        }
        if (key === selectedKeyRef.current) {
          setRowNodeState((current) => {
            if (!node) return current?.key === key ? null : current;
            if (current?.key === key && current.node === node) return current;
            return { key, node };
          });
        }
      };
      rowRefCallbacks.current.set(key, callback);
    }
    return callback;
  }, []);
  const [clippedState, setClippedState] = useState<{ key: string | null; clipped: boolean }>({
    key: null,
    clipped: false,
  });
  const anchorClipped = clippedState.key === selectedKey && clippedState.clipped;
  const hasLevelContent = !loading && rowHasLevelContent(selected);
  const levelPanelOpen =
    !closing && dialogEl !== null && levelMenuOpen && hasLevelContent && !anchorClipped;
  // Combine dialog X bounds with the active row's Y bounds so the card sits outside the dialog
  // edge (and flips outside its left edge) while tracking the hovered or keyboard-active row.
  const popoverAnchor = useMemo(() => {
    if (!dialogEl) return null;
    return {
      get contextElement() {
        const el = rowNode?.isConnected
          ? rowNode
          : selectedKey
            ? rowElements.current.get(selectedKey)
            : undefined;
        return el?.isConnected ? el : dialogEl;
      },
      getBoundingClientRect() {
        const dialog = dialogEl.getBoundingClientRect();
        const el = rowNode?.isConnected
          ? rowNode
          : selectedKey
            ? rowElements.current.get(selectedKey)
            : undefined;
        const row = el?.isConnected ? el.getBoundingClientRect() : undefined;
        if (!row) return new DOMRect(dialog.left, dialog.top, dialog.width, 0);
        return new DOMRect(dialog.left, row.top, dialog.width, row.height);
      },
    };
  }, [dialogEl, selectedKey, rowNode]);
  const levelSideOffset = useCallback(
    ({ side }: { side: string }) => {
      if ((side === "bottom" || side === "top") && dialogEl) {
        const el = rowNode?.isConnected
          ? rowNode
          : selectedKey
            ? rowElements.current.get(selectedKey)
            : undefined;
        const dialog = dialogEl.getBoundingClientRect();
        if (el?.isConnected) {
          const row = el.getBoundingClientRect();
          return side === "bottom"
            ? Math.max(LEVELS_PANEL_GAP, dialog.bottom - row.bottom + LEVELS_PANEL_GAP)
            : Math.max(LEVELS_PANEL_GAP, row.top - dialog.top + LEVELS_PANEL_GAP);
        }
        return side === "bottom" ? dialog.height + LEVELS_PANEL_GAP : LEVELS_PANEL_GAP;
      }
      return LEVELS_PANEL_GAP;
    },
    [dialogEl, selectedKey, rowNode],
  );
  useEffect(() => {
    if (closing || dialogEl === null || !selectedKey) return undefined;
    const scroller = modelList.current?.getScrollableNode();
    if (!scroller) return undefined;
    const checkClipped = () => {
      const rowEl = rowNode ?? rowElements.current.get(selectedKey);
      if (!rowEl?.isConnected) return;
      const row = rowEl.getBoundingClientRect();
      const listRect = scroller.getBoundingClientRect();
      const clipped = row.bottom <= listRect.top || row.top >= listRect.bottom;
      setClippedState((current) =>
        current.key === selectedKey && current.clipped === clipped
          ? current
          : { key: selectedKey, clipped },
      );
    };
    checkClipped();
    if (!levelMenuOpen || !hasLevelContent) return undefined;
    scroller.addEventListener("scroll", checkClipped, { passive: true });
    return () => scroller.removeEventListener("scroll", checkClipped);
  }, [
    levelMenuOpen,
    closing,
    dialogEl,
    hasLevelContent,
    selectedKey,
    rowNode,
    rows,
    query,
    instance,
  ]);
  // A chosen level keeps the picker open: focus stays there, and returns to it once an in-flight
  // apply has stopped disabling the column.
  useEffect(() => {
    const wanted = wantedLevel.current;
    if (busy || wanted === undefined) return;
    const button = [
      ...(levelsRoot.current?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].find((candidate) => candidate.dataset["level"] === wanted);
    if (!button || button.disabled) return;
    wantedLevel.current = undefined;
    button.focus();
  }, [busy]);
  // Opened for reasoning or via ArrowRight: retry briefly until the portaled popover mounts.
  useEffect(() => {
    if (!focusLevelOnOpen.current) return undefined;
    if (closing || levelPanelTrigger !== "keyboard") {
      focusLevelOnOpen.current = false;
      return undefined;
    }
    if (!levelPanelOpen) return undefined;
    let frame = 0;
    let attempt = 0;
    const focusLevel = () => {
      if (!focusLevelOnOpen.current) return;
      const button =
        levelsRoot.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? null;
      if (button === null) {
        if (attempt++ < 20) frame = requestAnimationFrame(focusLevel);
        else focusLevelOnOpen.current = false;
        return;
      }
      focusLevelOnOpen.current = false;
      button.focus();
    };
    focusLevel();
    return () => cancelAnimationFrame(frame);
  });
  function openLevelsAndFocus() {
    if (!selected || !rowHasLevelContent(selected)) return false;
    stopSafeTravel();
    focusLevelOnOpen.current = true;
    const button = levelsRoot.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    setLevelPanelTrigger("keyboard");
    if (levelPanelOpen && button) {
      focusLevelOnOpen.current = false;
      button.focus();
      return true;
    }
    return true;
  }
  // Keep mutable callbacks and UI flags fresh inside LegendList row closures without forcing
  // extra row renders for callback identity changes alone.
  const latestRef = useRef({
    busy: !!busy,
    onModel,
    onFavorite,
    setHighlight,
    openLevelsAndFocus,
    rowHasLevelContent,
    selected,
    selectedLevels,
    visible,
    favorites,
    globalSearch,
    highlight,
    levelMenuOpen,
    levelPanelTrigger,
    levelPanelOpen,
  });
  useLayoutEffect(() => {
    busyRef.current = !!busy;
    latestRef.current = {
      busy: !!busy,
      onModel,
      onFavorite,
      setHighlight,
      openLevelsAndFocus,
      rowHasLevelContent,
      selected,
      selectedLevels,
      visible,
      favorites,
      globalSearch,
      highlight,
      levelMenuOpen,
      levelPanelTrigger,
      levelPanelOpen,
    };
  });
  // Row extras must not change on highlight: hover updates only the two rows through the
  // selection store, so the virtual list never re-renders or re-measures the whole visible set.
  const rowLevelText = level ? (levelLabel?.(level) ?? level) : "";
  const rowExtraData = JSON.stringify([
    !!busy,
    level ?? "",
    rowLevelText,
    levels,
    !!onFavorite,
    combined,
    instance,
  ]);
  const rem = rootFontSizePx();
  function revealModelRow(rowIndex: number, modelKey: string, direction: number) {
    if (rowIndex < 0) return;
    const list = modelList.current;
    if (!list) return;
    const scroller = list.getScrollableNode();
    const targetRow = rowElements.current.get(modelKey);
    const sampleRow =
      targetRow ?? scroller?.querySelector<HTMLElement>(".model-picker-option") ?? null;
    const rowHeight = sampleRow?.getBoundingClientRect().height ?? (onFavorite ? 38 : 30);
    const stickyHeight =
      scroller?.querySelector<HTMLElement>(".model-picker-provider")?.getBoundingClientRect()
        .height ?? 0;
    // Keep one full row beyond the selection in the direction of travel, and never let the sticky
    // provider heading cover the selected row.
    const reserve = rowHeight + 2;
    const viewportMargin =
      direction > 0
        ? { start: stickyHeight, end: reserve }
        : { start: stickyHeight + reserve, end: 0 };
    void list.scrollIndexIntoView({ index: rowIndex, animated: false, viewportMargin });
  }
  function moveModel(direction: number) {
    if (!visible.length) return;
    stopSafeTravel();
    const start =
      active >= 0
        ? active
        : selectedIndex >= 0
          ? selectedIndex
          : direction > 0
            ? -1
            : visible.length;
    let index = start;
    for (let count = 0; count < visible.length; count++) {
      index = (index + direction + visible.length) % visible.length;
      if (!visible[index]?.disabled) {
        const next = visible[index]!;
        setHighlight(next.key);
        if (levelPanelTrigger !== null && !rowHasLevelContent(next)) {
          focusLevelOnOpen.current = false;
          setLevelPanelTrigger(null);
        }
        const row = rows.findIndex((item) => item.type === "model" && item.index === index);
        if (row >= 0) revealModelRow(row, next.key, direction);
        break;
      }
    }
  }
  function moveInstance(direction: number) {
    if (busy || !instances.length) return;
    let index = Math.max(
      0,
      instances.findIndex((item) => item.key === instance),
    );
    // A refused instance stays visible with its reason; the keyboard steps over it.
    for (let count = 0; count < instances.length; count++) {
      index = (index + direction + instances.length) % instances.length;
      if (!instances[index]?.disabled) break;
    }
    const next = instances[index]!;
    if (next.disabled) return;
    focusInstance.current = next.key;
    stopSafeTravel();
    focusLevelOnOpen.current = false;
    setLevelPanelTrigger(null);
    onInstance(next.key);
  }
  return (
    <HintGroup>
      <div
        className="model-picker-body"
        aria-busy={busy || pendingLevels || loading || undefined}
        onKeyDown={(event) => {
          // One Escape closes the picker wherever the keyboard is: the card, the search field or
          // the level submenu. Base UI's own dismissal can treat the portaled submenu as a layer
          // of its own, which reads as a second Escape being required.
          if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing)
            return;
          if (busy) return;
          event.preventDefault();
          onDismiss();
        }}
      >
        <div className="model-picker-columns" data-searching={globalSearch || undefined}>
          {!globalSearch && (
            <div
              ref={instanceRef}
              role="radiogroup"
              aria-label="Instances"
              tabIndex={0}
              className="model-picker-rail"
              onKeyDown={(event) => {
                if (
                  event.nativeEvent.isComposing ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.altKey ||
                  event.shiftKey
                )
                  return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  moveInstance(event.key === "ArrowDown" ? 1 : -1);
                }
                if (/^[1-9]$/.test(event.key) && onQuickChoice && !busy) {
                  event.preventDefault();
                  onQuickChoice(Number(event.key) - 1);
                } else if (searchModels && event.key.length === 1 && event.key !== " ") {
                  event.preventDefault();
                  searchRef.current?.focus();
                  onQuery(event.key);
                  onSearch?.(event.key);
                  const nextVisible = filterModels(event.key);
                  const first =
                    nextVisible.find((model) => model.current) ??
                    nextVisible.find((model) => !model.disabled);
                  setHighlight(first && !first.current ? first.key : null);
                  stopSafeTravel();
                  focusLevelOnOpen.current = false;
                  setLevelPanelTrigger(null);
                }
              }}
            >
              <div ref={instanceList} className="model-picker-rail-list">
                {instances.map((item, index) => (
                  // The rail shows a glyph and a badge, so the instance's name is a hint: hover and
                  // keyboard focus both reveal it, unlike a native `title`.
                  <Hint key={item.key} content={item.hint ?? item.name} side="right">
                    <button
                      type="button"
                      role="radio"
                      id={`${id}-instance-${index}`}
                      aria-checked={item.key === instance}
                      aria-label={item.hint ? `${item.name}. ${item.hint}` : item.name}
                      aria-disabled={busy || item.disabled || undefined}
                      tabIndex={item.key === tabStop ? 0 : -1}
                      className={railButtonClass}
                      onClick={() => {
                        if (busy || item.disabled) return;
                        stopSafeTravel();
                        focusLevelOnOpen.current = false;
                        setLevelPanelTrigger(null);
                        onInstance(item.key);
                      }}
                    >
                      {item.kind === "favorites" ? (
                        <Icon name="starred" />
                      ) : (
                        <InstanceIcon source={item} />
                      )}
                    </button>
                  </Hint>
                ))}
              </div>
            </div>
          )}
          <div className="model-picker-models">
            <div className="visual-search-band">
              <SearchIcon aria-hidden="true" className="visual-search-band-icon" />
              <input
                ref={searchRef}
                aria-label="Search models"
                placeholder="Search models…"
                role="combobox"
                aria-expanded="true"
                aria-autocomplete="list"
                aria-controls={`${id}-model-list`}
                aria-activedescendant={
                  selectedIndex >= 0 ? `${id}-model-${selectedIndex}` : undefined
                }
                value={query}
                autoComplete="off"
                spellCheck={false}
                className="visual-search-band-input"
                onChange={(event) => {
                  const nextQuery = event.target.value;
                  onQuery(nextQuery);
                  onSearch?.(nextQuery);
                  // Pin the first non-current search match in the event handler (avoiding
                  // render-phase or effect setState) so refreshes cannot redirect Enter.
                  const nextVisible = filterModels(nextQuery);
                  const first =
                    nextVisible.find((model) => model.current) ??
                    nextVisible.find((model) => !model.disabled);
                  setHighlight(first && !first.current ? first.key : null);
                  stopSafeTravel();
                }}
                onCompositionStart={guard.start}
                onCompositionEnd={guard.end}
                onKeyDown={(event) => {
                  guard.noteKey(event.key);
                  if (event.key === "Enter" && guard.isComposition(event)) {
                    guard.consume();
                    event.preventDefault();
                    return;
                  }
                  if (
                    event.nativeEvent.isComposing ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.altKey ||
                    event.shiftKey
                  )
                    return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    moveModel(event.key === "ArrowDown" ? 1 : -1);
                  }
                  if (
                    event.key === "ArrowRight" &&
                    selectedLevels.length > 0 &&
                    event.currentTarget.selectionStart === event.currentTarget.value.length &&
                    event.currentTarget.selectionEnd === event.currentTarget.value.length
                  ) {
                    if (openLevelsAndFocus()) event.preventDefault();
                  }
                  if (event.key === "Enter") {
                    const model = selected;
                    if (model && !model.disabled && !busy) {
                      event.preventDefault();
                      onModel(model.key);
                    }
                  }
                }}
              />
              <div className="size-6 shrink-0">
                {onRefresh && (
                  <Hint content={refreshHint ?? "Refresh"}>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Refresh"
                      aria-busy={checking || undefined}
                      focusableWhenDisabled
                      disabled={checking || busy}
                      onClick={onRefresh}
                    >
                      <RefreshCwIcon
                        aria-hidden="true"
                        className={checking ? "model-picker-refreshing" : undefined}
                      />
                    </Button>
                  </Hint>
                )}
              </div>
            </div>
            {loading && !models.length && !error && <ColdCatalogStatus key={instance} />}
            {emptyMessage !== undefined && (
              <div role="status" className="model-picker-empty">
                {emptyMessage}
              </div>
            )}
            <LegendList
              ref={modelList}
              data={rows}
              alwaysRender={{
                keys: selected ? [`model:${selected.key}`] : [],
              }}
              extraData={rowExtraData}
              recycleItems={false}
              keyExtractor={(item: PickerRow) => item.key}
              getItemType={(item: PickerRow) => item.type}
              estimatedItemSize={onFavorite ? 38 : 30}
              estimatedListSize={{ width: 356, height: 348 }}
              className="model-picker-list"
              contentContainerClassName={
                rows[0]?.type === "group" ? "" : "model-picker-list-content"
              }
              stickyHeaderIndices={stickyHeaderIndices}
              role="listbox"
              id={`${id}-model-list`}
              aria-label="Models"
              getFixedItemSize={(item: PickerRow) =>
                (item.type === "group" ? 1.5 : onFavorite ? 2.375 : 1.875) * rem
              }
              renderItem={({ item }: { item: PickerRow }) =>
                item.type === "group" ? (
                  <div role="presentation" className="model-picker-provider">
                    {item.label}
                  </div>
                ) : (
                  <PickerOptionRow
                    item={item}
                    id={id}
                    combined={combined}
                    busy={!!busy}
                    favoriteControl={!!onFavorite}
                    level={level}
                    levelLabel={levelLabel}
                    levelsLength={levels.length}
                    itemCount={visible.length}
                    selection={selectionStore}
                    latestRef={latestRef}
                    searchRef={searchRef}
                    suppressedRowMove={suppressedRowMove}
                    recordRowPointer={(x, y) => {
                      rowPointer.current = { x, y };
                    }}
                    clearFocusLevelOnOpen={() => {
                      focusLevelOnOpen.current = false;
                    }}
                    setLevelPanelTrigger={setLevelPanelTrigger}
                    stopSafeTravel={stopSafeTravel}
                    startSafeTravel={startSafeTravel}
                    getRowRef={getRowRef}
                  />
                )
              }
            />
            {listStatus !== undefined && (
              <div
                className="model-picker-list-status"
                data-error={
                  !!error || (!!modelStatus && !partial && visible.length > 0) || undefined
                }
                role={error ? "alert" : "status"}
              >
                <span className="min-w-0">{listStatus}</span>
                {error === undefined &&
                  modelStatus !== undefined &&
                  (onRetryModels ?? onRetryStatus) !== undefined &&
                  !loading && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={checking}
                      onClick={(event) => {
                        // The Retry row may disappear while loading; keep the keyboard in this picker.
                        if (document.activeElement === event.currentTarget)
                          searchRef.current?.focus();
                        // `modelStatus` is the sentence shown here; when it is the live catalog's,
                        // its own refresh is the action that sentence names.
                        (onRetryModels ?? onRetryStatus)?.();
                      }}
                    >
                      {partial ? "Refresh" : "Retry"}
                    </Button>
                  )}
              </div>
            )}
          </div>
        </div>
        {/* Single persistent Popover.Root anchored to dialog X and active row Y to avoid remount flicker. */}
        <Popover.Root open={levelPanelOpen} modal={false} onOpenChange={() => {}}>
          {levelPanelOpen && (
            <Popover.Portal>
              <Popover.Positioner
                anchor={popoverAnchor}
                side="right"
                align="start"
                sideOffset={levelSideOffset}
                collisionPadding={LEVELS_PANEL_INSET}
                collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "end" }}
                className="model-picker-levels-positioner"
              >
                <div
                  ref={(node) => {
                    levelsRoot.current = node;
                    levelsPanel.current = node;
                  }}
                  className="model-picker-levels-popover"
                  style={LEVELS_PANEL_VARS}
                  role="group"
                  aria-label={
                    activeLevelTitle === "Thinking"
                      ? "Thinking levels"
                      : `${activeLevelTitle} options`
                  }
                  aria-busy={pendingLevels || pendingLevel !== undefined || undefined}
                  onMouseLeave={() => {
                    if (levelPanelTrigger === "hover" && !safeTravel.current) closeHoverPanel();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      stopSafeTravel();
                      focusLevelOnOpen.current = false;
                      setLevelPanelTrigger(null);
                      searchRef.current?.focus();
                    }
                  }}
                >
                  {pendingLevels ? (
                    <div className="model-picker-level-skeletons" aria-hidden="true">
                      {SKELETON_ROWS.map((row) => (
                        <div key={row} className="model-picker-level-skeleton" />
                      ))}
                    </div>
                  ) : selectedLevels.length > 0 ? (
                    <>
                      <Toolbar.Root
                        orientation="vertical"
                        aria-label={activeLevelTitle}
                        className="model-picker-levels"
                      >
                        {selectedLevels.map((value, index) => (
                          <Toolbar.Button
                            key={value}
                            ref={
                              value === level || (!level && index === 0) ? thinkingRef : undefined
                            }
                            type="button"
                            data-level={value}
                            data-pending={value === pendingLevel || undefined}
                            className="model-picker-level"
                            aria-pressed={canChangeLevel && value === level}
                            aria-busy={value === pendingLevel || undefined}
                            disabled={
                              busy || (canChangeLevel ? !onLevel : !canChooseCandidateLevel)
                            }
                            onMouseEnter={(event) => {
                              if (document.activeElement !== event.currentTarget) {
                                event.currentTarget.focus({ preventScroll: true });
                              }
                            }}
                            onClick={(event) => {
                              wantedLevel.current = value;
                              event.currentTarget.focus();
                              if (canChangeLevel) onLevel?.(value);
                              else if (selected && canChooseCandidateLevel)
                                onModelLevel?.(selected.key, value);
                            }}
                          >
                            <span className="model-picker-level-name">
                              {activeLevelLabel?.(value) ?? value}
                            </span>
                            <span className="model-picker-level-trail">
                              {canChangeLevel && value === level && (
                                <CheckIcon
                                  aria-hidden="true"
                                  className="model-picker-level-check"
                                />
                              )}
                              {value === previewedLevel && (
                                <span
                                  className="model-picker-level-remembered"
                                  role="img"
                                  aria-label="Remembered"
                                >
                                  <Icon name="remembered" size="chrome" />
                                </span>
                              )}
                            </span>
                          </Toolbar.Button>
                        ))}
                      </Toolbar.Root>
                      {/* A reason the levels cannot be trusted still applies when the last report left
                      some: the list alone would look selectable without it. */}
                      {levelStatus !== undefined && (
                        <div className="model-picker-levels-empty" role="status">
                          {levelStatus}
                        </div>
                      )}
                      {levelError !== undefined && (
                        <div className="model-picker-levels-empty" role="alert">
                          {levelError}
                        </div>
                      )}
                    </>
                  ) : (
                    <div
                      className="model-picker-levels-empty"
                      role={levelError ? "alert" : undefined}
                    >
                      {levelError ??
                        levelStatus ??
                        (selected?.levels === undefined
                          ? "Reasoning levels are unavailable."
                          : "This model has no reasoning levels.")}
                    </div>
                  )}
                </div>
              </Popover.Positioner>
            </Popover.Portal>
          )}
        </Popover.Root>
        {footer && <div className="model-picker-footer">{footer}</div>}
      </div>
    </HintGroup>
  );
}
