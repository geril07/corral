import type { AgentKind } from "@corral/protocol/rpc";
import type { ModelPolicy } from "@corral/protocol/models";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AgentIcon,
  Badge,
  Button,
  Checkbox,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  DialogActions,
  FormError,
  Icon,
  IconButton,
  Input,
  SegmentedControl,
  SegmentedOption,
  Switch,
  SortableRow,
  SortableRows,
  TaskDialog,
  VirtualWindow,
  useTaskDialogClose,
} from "../../common/ui/index.ts";

export interface VariableDraft {
  key: string;
  target: string;
  source: "Server variable" | "Stored secret";
  reference: string;
}

export interface ProfileDraft {
  displayName: string;
  command: string;
  variables?: readonly VariableDraft[] | undefined;
}

export interface AgentTarget {
  key: string;
  kind: AgentKind;
  name: string;
  displayName: string;
  command: string;
  commandSource?: "default" | "global" | undefined;
  enabled: boolean;
  isProfile?: boolean | undefined;
  variables?: readonly VariableDraft[] | undefined;
  availability?:
    | {
        found?: boolean | undefined;
        chatDriver?: boolean | undefined;
        version?: string | undefined;
      }
    | undefined;
  problems?: readonly string[] | undefined;
}

export interface ModelRow {
  id: string;
  name: string;
  provider: string | null;
  /** Human-readable provider name from the catalog; the provider slug is the fallback. */
  providerName?: string | undefined;
  favorite: boolean;
  enabled: boolean;
  configuredDefault?: boolean | undefined;
}

export interface MissingRule {
  action: "allow" | "deny";
  rule: import("@corral/protocol/models").ModelRule;
}
export interface MissingFavorite {
  provider: string | null;
  id: string;
}

function providerStatus(target: AgentTarget): string | undefined {
  if (!target.enabled) return "Disabled";
  if (target.availability?.found === undefined) return undefined;
  if (!target.availability.found) return "Not found";
  if (target.availability.chatDriver === false) return "Unavailable";
  return "Ready";
}

function Order({
  label,
  index,
  length,
  move,
}: {
  label: string;
  index: number;
  length: number;
  move: (direction: -1 | 1) => void;
}) {
  if (length < 2) return null;
  return (
    <div className="flex shrink-0 text-muted-foreground">
      <IconButton
        label={`Move ${label} up`}
        icon="up"
        size="icon-micro"
        disabled={index <= 0}
        onClick={() => move(-1)}
      />
      <IconButton
        label={`Move ${label} down`}
        icon="down"
        size="icon-micro"
        disabled={index < 0 || index >= length - 1}
        onClick={() => move(1)}
      />
    </div>
  );
}

interface AddProfileProps {
  agents: readonly AgentTarget[];
  initialKind: AgentKind;
  onAdd: (kind: AgentKind, draft: ProfileDraft) => Promise<void>;
}

export function AddProfileDialog({
  agents,
  initialKind,
  onAdd,
  onClose,
}: AddProfileProps & { onClose: () => void }) {
  return (
    <TaskDialog title="Add profile" onClose={onClose}>
      <ProfileForm agents={agents} initialKind={initialKind} onAdd={onAdd} />
    </TaskDialog>
  );
}

function draftValid(draft: ProfileDraft, requireName = true): boolean {
  return (
    (!requireName || draft.displayName.trim() !== "") &&
    (draft.variables ?? []).every((row) => row.target.trim() && row.reference.trim())
  );
}

function ProfileForm({ agents, initialKind, onAdd }: AddProfileProps) {
  const close = useTaskDialogClose();
  const [kind, setKind] = useState(initialKind);
  const [choosing, setChoosing] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState<ProfileDraft>({
    displayName: "",
    command: "",
    variables: [],
  });
  const valid = draftValid(draft);
  if (choosing)
    return (
      <>
        <div role="group" aria-label="Choose agent" className="grid grid-cols-2 gap-2">
          {agents.map((agent) => (
            <Button
              key={agent.kind}
              variant="outline"
              layout="navigation"
              size="row"
              autoFocus={agent.kind === kind}
              onClick={() => {
                setKind(agent.kind);
                setChoosing(false);
              }}
            >
              <AgentIcon kind={agent.kind} /> {agent.name}
            </Button>
          ))}
        </div>
        <DialogActions>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
        </DialogActions>
      </>
    );
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || saving) return;
        setSaving(true);
        setError(undefined);
        void onAdd(kind, { ...draft, displayName: draft.displayName.trim() })
          .then(() => close?.())
          .catch((reason: unknown) => {
            setError(reason instanceof Error ? reason.message : String(reason));
          })
          .finally(() => setSaving(false));
      }}
    >
      <div className="flex items-center gap-2 font-label">
        <AgentIcon kind={kind} />
        {agents.find((agent) => agent.kind === kind)?.name}
      </div>
      <ProfileFields
        value={draft}
        kind={kind}
        showDisplayName
        autoFocusName
        onChange={(patch) => setDraft({ ...draft, ...patch })}
      />
      {error !== undefined && <FormError>{error}</FormError>}
      <DialogActions>
        <Button type="button" variant="outline" onClick={() => setChoosing(true)}>
          <Icon name="back" size="chrome" /> Back
        </Button>
        <Button type="submit" disabled={!valid || saving}>
          Create profile
        </Button>
      </DialogActions>
    </form>
  );
}

function ProfileFields({
  value,
  kind,
  showDisplayName,
  autoFocusName,
  onChange,
  onCommit,
  onBlur,
}: {
  value: ProfileDraft;
  kind: AgentKind;
  showDisplayName: boolean;
  autoFocusName?: boolean;
  onChange: (patch: Partial<ProfileDraft>) => void;
  onCommit?: (value: ProfileDraft) => void;
  onBlur?: (value: ProfileDraft) => void;
}) {
  const variables = value.variables;
  const updateVariable = (key: string, patch: Partial<VariableDraft>, commit = false) => {
    const next: ProfileDraft = {
      ...value,
      variables: variables?.map((row) => (row.key === key ? { ...row, ...patch } : row)) ?? [],
    };
    if (commit) onCommit?.(next);
    else onChange(next);
  };
  return (
    <div className="shrink-0 divide-y divide-border border-b border-border">
      {showDisplayName && (
        <div className="flex items-center justify-between gap-3 py-2 text-body">
          Display name
          <span className="w-3/5">
            <Input
              autoFocus={autoFocusName}
              aria-label="Display name"
              placeholder="e.g. Work"
              value={value.displayName}
              onChange={(e) => onChange({ ...value, displayName: e.target.value })}
              onBlur={(e) => onBlur?.({ ...value, displayName: e.target.value })}
            />
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-3 py-2 text-body">
        <span className="shrink-0">Command</span>
        <span className="w-3/5">
          <Input
            aria-label="Command"
            placeholder={kind}
            value={value.command}
            spellCheck={false}
            onChange={(e) => onChange({ ...value, command: e.target.value })}
            onBlur={(e) => onBlur?.({ ...value, command: e.target.value })}
          />
        </span>
      </div>
      {variables !== undefined && (
        <div className="flex flex-col gap-2 py-2">
          <div className="flex items-center justify-between gap-3 text-body">
            Environment
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() =>
                onChange({
                  ...value,
                  variables: [
                    ...variables,
                    {
                      key: crypto.randomUUID(),
                      target: "",
                      source: "Server variable",
                      reference: "",
                    },
                  ],
                })
              }
            >
              <Icon name="add" size="row" /> Add variable
            </Button>
          </div>
          {variables.map((row, index) => (
            <div
              key={row.key}
              className="flex flex-col gap-2 rounded-md border border-border bg-layer-01 p-2"
            >
              <div className="flex items-center gap-2">
                <Input
                  aria-label={`Variable name ${index + 1}`}
                  placeholder="Variable name"
                  spellCheck={false}
                  value={row.target}
                  onChange={(e) => updateVariable(row.key, { target: e.target.value })}
                  onBlur={() => onBlur?.(value)}
                />
                <IconButton
                  type="button"
                  icon="close"
                  size="icon-xs"
                  label={`Remove variable ${row.target || index + 1}`}
                  onClick={() => {
                    const next = {
                      ...value,
                      variables: variables.filter((item) => item.key !== row.key),
                    };
                    onCommit?.(next);
                  }}
                />
              </div>
              <div className="flex items-center gap-2">
                <Combobox
                  items={["Server variable", "Stored secret"]}
                  value={row.source}
                  onValueChange={(source) => {
                    if (source === "Server variable" || source === "Stored secret")
                      updateVariable(row.key, { source }, true);
                  }}
                >
                  <ComboboxButton aria-label={`Variable source ${index + 1}`}>
                    {row.source}
                  </ComboboxButton>
                  <ComboboxContent>
                    <ComboboxList>
                      {(item: string) => (
                        <ComboboxItem key={item} value={item}>
                          {item}
                        </ComboboxItem>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
                <Input
                  aria-label={`${row.source} name ${index + 1}`}
                  placeholder={`${row.source} name`}
                  spellCheck={false}
                  value={row.reference}
                  onChange={(e) => updateVariable(row.key, { reference: e.target.value })}
                  onBlur={() => onBlur?.(value)}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function draftOf(target: AgentTarget): ProfileDraft {
  return {
    displayName: target.displayName,
    command: target.command,
    variables: target.variables,
  };
}

function AgentDetail({
  target,
  onSave,
  children,
}: {
  target: AgentTarget;
  onSave: (target: AgentTarget, draft: ProfileDraft) => Promise<void>;
  children: React.ReactNode;
}) {
  const snapshot = draftOf(target);
  const signature = JSON.stringify(snapshot);
  const [draft, setDraft] = useState<ProfileDraft>(snapshot);
  const [error, setError] = useState<string>();
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    setDraft(draftOf(target));
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- target.key and signature capture the target's editable content.
  }, [target.key, signature]);
  const commit = (value: ProfileDraft) => {
    if (JSON.stringify(value) === signature) return;
    setDraft(value);
    setError(undefined);
    queue.current = queue.current
      .then(() => onSave(target, value))
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason));
      });
  };
  const title = target.displayName.trim() || target.name;
  const status = providerStatus(target);
  const version = target.availability?.version;
  return (
    <div key={target.key} className="agent-settings-detail flex min-w-0 flex-col gap-3 p-4">
      <div className="flex shrink-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <AgentIcon kind={target.kind} />
          <h3 className="m-0 min-w-0 truncate text-title font-title" title={title}>
            {title}
          </h3>
          {version !== undefined && (
            <span className="shrink-0 font-mono text-caption text-faint">v{version}</span>
          )}
        </div>
        {status !== undefined && <p className="m-0 text-caption text-muted-foreground">{status}</p>}
      </div>
      <ProfileFields
        value={draft}
        kind={target.kind}
        showDisplayName={target.isProfile === true}
        onChange={(patch) => setDraft({ ...draft, ...patch })}
        onCommit={commit}
        onBlur={commit}
      />
      {error !== undefined && <FormError>{error}</FormError>}
      {target.problems !== undefined && target.problems.length > 0 && (
        <div className="flex shrink-0 flex-col gap-1" role="alert">
          {target.problems.map((problem) => (
            <FormError key={problem}>{problem}</FormError>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}

export function AgentSettingsView({
  targets,
  target,
  onSelect,
  onReorder,
  onToggleEnabled,
  onSave,
  children,
}: {
  targets: readonly AgentTarget[];
  target: AgentTarget;
  onSelect: (key: string) => void;
  onReorder: (from: number, to: number) => void;
  onToggleEnabled: (target: AgentTarget, enabled: boolean) => Promise<void>;
  onSave: (target: AgentTarget, draft: ProfileDraft) => Promise<void>;
  children: React.ReactNode;
}) {
  return (
    <div className="agent-settings-layout">
      <div className="agent-settings-grid">
        <nav aria-label="Providers" className="agent-settings-targets min-w-0">
          <SortableRows ids={targets.map((entry) => entry.key)} onReorder={onReorder}>
            {targets.map((entry) => {
              const name = entry.displayName.trim() || entry.name;
              const selected = target.key === entry.key;
              const status = providerStatus(entry);
              const version = entry.availability?.version;
              return (
                <SortableRow key={entry.key} id={entry.key} label={name} selected={selected}>
                  <Button
                    id={`settings-provider-${entry.key}`}
                    variant="activity"
                    layout="agent"
                    aria-label={name}
                    aria-current={selected || undefined}
                    onClick={() => onSelect(entry.key)}
                  >
                    <AgentIcon kind={entry.kind} />
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-start">
                      <span className="flex max-w-full items-baseline gap-1.5">
                        <span
                          className={`min-w-0 truncate ${entry.enabled ? "text-foreground" : "text-faint"}`}
                          title={name}
                        >
                          {name}
                        </span>
                        {version !== undefined && (
                          <span className="shrink-0 font-mono text-caption text-faint">
                            v{version}
                          </span>
                        )}
                      </span>
                      {status !== undefined && (
                        <span className="text-caption leading-3.5 text-faint">{status}</span>
                      )}
                    </span>
                  </Button>
                  <Switch
                    aria-label={`Enable ${name}`}
                    checked={entry.enabled}
                    onCheckedChange={(enabled) => {
                      void onToggleEnabled(entry, enabled).catch(() => undefined);
                    }}
                  />
                </SortableRow>
              );
            })}
          </SortableRows>
        </nav>
        <AgentDetail target={target} onSave={onSave}>
          {children}
        </AgentDetail>
      </div>
    </div>
  );
}

const VIRTUALIZE_THRESHOLD = 60;
const ROW_HEIGHT = 32;
const HEADER_HEIGHT = 36;
const OVERSCAN = 10;

type ModelListItem =
  | { kind: "favorites-header"; key: string; height: number }
  | {
      kind: "provider-header";
      key: string;
      height: number;
      provider: string | null;
      label: string;
      enabled: number;
      total: number;
      providerRows: readonly ModelRow[];
      blocked: boolean;
      providerIndex: number;
      namedCount: number;
    }
  | {
      kind: "model-row";
      key: string;
      height: number;
      row: ModelRow;
      rowKind: "favorite" | "model";
      index: number;
      length: number;
    };

export function AgentModels({
  targetDisabled = false,
  disconnected = false,
  rows,
  providers,
  policy,
  mode,
  ready,
  checking,
  catalogLoading,
  catalogFailed,
  catalogStatus,
  preferencesLoading,
  preferencesFailure,
  preferencesRetry,
  mutationError,
  missingRules,
  missingFavorites,
  onMode,
  onEnabled,
  onStar,
  onMoveFavorite,
  onMoveModel,
  onMoveProvider,
  onUnblockProvider,
  onRemoveRule,
  onUnstarMissing,
  onRefresh,
}: {
  targetDisabled?: boolean | undefined;
  disconnected?: boolean | undefined;
  rows: readonly ModelRow[];
  providers: readonly (string | null)[];
  policy: ModelPolicy;
  mode: ModelPolicy["mode"];
  ready: boolean;
  checking: boolean;
  catalogLoading: boolean;
  catalogFailed: boolean;
  catalogStatus?: string | undefined;
  preferencesLoading: boolean;
  preferencesFailure: boolean;
  preferencesRetry: () => void;
  mutationError?: { message: string; retry: () => void } | null | undefined;
  missingRules: readonly MissingRule[];
  missingFavorites: readonly MissingFavorite[];
  onMode: (mode: ModelPolicy["mode"]) => void;
  onEnabled: (rows: readonly ModelRow[], enabled: boolean) => void;
  onStar: (row: ModelRow) => void;
  onMoveFavorite: (row: ModelRow, direction: -1 | 1) => void;
  onMoveModel: (row: ModelRow, direction: -1 | 1) => void;
  onMoveProvider: (provider: string | null, direction: -1 | 1) => void;
  onUnblockProvider: (provider: string) => void;
  onRemoveRule: (
    action: "allow" | "deny",
    rule: import("@corral/protocol/models").ModelRule,
  ) => void;
  onUnstarMissing: (favorite: MissingFavorite) => void;
  onRefresh: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  const terms = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const filtering = terms.length > 0 || filter !== "";
  const providerKey = (provider: string | null) => JSON.stringify(provider);

  const providerLabels = useMemo(() => {
    const map = new Map<string | null, string>();
    for (const row of rows) {
      if (!map.has(row.provider) && row.providerName) map.set(row.provider, row.providerName);
    }
    return map;
  }, [rows]);
  const providerLabel = (provider: string | null) =>
    providerLabels.get(provider) ?? provider ?? "Other";

  const blockedProviders = useMemo(() => {
    const set = new Set<string | null>();
    for (const rule of policy.deny) {
      if (rule.type === "provider") set.add(rule.provider);
    }
    return set;
  }, [policy.deny]);

  const { visible, count, editable, enabledEditable, items } = useMemo(() => {
    let enabledCount = 0;
    let enabledEditableCount = 0;
    const editableList: ModelRow[] = [];
    const visibleList: ModelRow[] = [];
    const allFavorites: ModelRow[] = [];
    const visibleFavorites: ModelRow[] = [];
    const rowsByProvider = new Map<string | null, ModelRow[]>();
    const nonFavByProvider = new Map<string | null, ModelRow[]>();
    const visibleNonFavByProvider = new Map<string | null, ModelRow[]>();

    for (const row of rows) {
      if (row.enabled) enabledCount++;
      if (!blockedProviders.has(row.provider)) {
        editableList.push(row);
        if (row.enabled) enabledEditableCount++;
      }
      if (row.favorite) allFavorites.push(row);
      const pList = rowsByProvider.get(row.provider);
      if (pList) pList.push(row);
      else rowsByProvider.set(row.provider, [row]);
      if (!row.favorite) {
        const nfList = nonFavByProvider.get(row.provider);
        if (nfList) nfList.push(row);
        else nonFavByProvider.set(row.provider, [row]);
      }

      const matchesFilter = filter === "" || providerKey(row.provider) === filter;
      const matchesTerms =
        terms.length === 0 ||
        (() => {
          const hay =
            `${row.name} ${row.providerName ?? ""} ${row.provider ?? ""}/${row.id}`.toLowerCase();
          return terms.every((term) => hay.includes(term));
        })();
      if (matchesFilter && matchesTerms) {
        visibleList.push(row);
        if (row.favorite) visibleFavorites.push(row);
        else {
          const vList = visibleNonFavByProvider.get(row.provider);
          if (vList) vList.push(row);
          else visibleNonFavByProvider.set(row.provider, [row]);
        }
      }
    }

    const flat: ModelListItem[] = [];
    if (visibleFavorites.length > 0) {
      flat.push({ kind: "favorites-header", key: "header:favorites", height: HEADER_HEIGHT });
      const favIndex = new Map(allFavorites.map((row, i) => [row, i]));
      for (const row of visibleFavorites) {
        flat.push({
          kind: "model-row",
          key: `fav:${row.provider ?? ""}/${row.id}`,
          height: ROW_HEIGHT,
          row,
          rowKind: "favorite",
          index: favIndex.get(row) ?? -1,
          length: allFavorites.length,
        });
      }
    }

    const namedProviders = providers.filter((entry): entry is string => entry !== null);
    const namedIndex = new Map(namedProviders.map((entry, i) => [entry, i]));
    for (const provider of providers) {
      const providerRows = rowsByProvider.get(provider) ?? [];
      const all = nonFavByProvider.get(provider) ?? [];
      const list = visibleNonFavByProvider.get(provider) ?? [];
      if (!list.length && (filtering || !all.length)) continue;
      let providerEnabled = 0;
      for (const row of providerRows) if (row.enabled) providerEnabled++;
      const label = providerLabels.get(provider) ?? provider ?? "Other";
      flat.push({
        kind: "provider-header",
        key: `provider:${providerKey(provider)}`,
        height: HEADER_HEIGHT,
        provider,
        label,
        enabled: providerEnabled,
        total: providerRows.length,
        providerRows,
        blocked: blockedProviders.has(provider),
        providerIndex: provider === null ? -1 : (namedIndex.get(provider) ?? -1),
        namedCount: namedProviders.length,
      });
      const rowIndex = new Map(all.map((row, i) => [row, i]));
      for (const row of list) {
        flat.push({
          kind: "model-row",
          key: `model:${row.provider ?? ""}/${row.id}`,
          height: ROW_HEIGHT,
          row,
          rowKind: "model",
          index: rowIndex.get(row) ?? -1,
          length: all.length,
        });
      }
    }

    return {
      visible: visibleList,
      count: enabledCount,
      editable: editableList,
      enabledEditable: enabledEditableCount,
      items: flat,
    };
  }, [rows, providers, blockedProviders, filter, terms, filtering, providerLabels]);

  const virtualized = items.length > VIRTUALIZE_THRESHOLD;

  // Measure the scroll viewport once and keep it updated on resize; only 1 ResizeObserver total.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node || !virtualized) return undefined;
    const update = () => {
      if (node.clientHeight > 0) setViewportHeight(node.clientHeight);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [virtualized]);

  const { offsets, totalHeight } = useMemo(() => {
    const nextOffsets: number[] = [];
    let y = 0;
    for (const item of items) {
      nextOffsets.push(y);
      y += item.height;
    }
    return { offsets: nextOffsets, totalHeight: y };
  }, [items]);

  const renderedItems = useMemo(() => {
    if (!virtualized) return { start: 0, slice: items, topPad: 0 };
    const minY = Math.max(0, scrollTop - OVERSCAN * ROW_HEIGHT);
    const maxY = scrollTop + viewportHeight + OVERSCAN * ROW_HEIGHT;
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid]! + items[mid]!.height < minY) lo = mid + 1;
      else hi = mid;
    }
    const start = lo;
    let end = start;
    while (end < items.length && offsets[end]! < maxY) end++;
    return {
      start,
      slice: items.slice(start, end),
      topPad: start < items.length ? offsets[start]! : totalHeight,
    };
  }, [virtualized, items, offsets, totalHeight, scrollTop, viewportHeight]);

  const bulkEnabled = enabledEditable === 0;
  const canBulk = ready && editable.length > 0;
  const disabled = !ready;

  const renderItem = (item: ModelListItem) => {
    if (item.kind === "favorites-header") {
      return (
        <div key={item.key} className="flex h-9 items-center px-2 text-caption text-faint">
          Favorites
        </div>
      );
    }
    if (item.kind === "provider-header") {
      return (
        <div
          key={item.key}
          className="flex h-9 items-center gap-2 border-t border-border px-2 text-caption"
        >
          <span className="min-w-0 flex-1 truncate" title={item.label}>
            {item.label}
          </span>
          <span>
            {item.enabled}/{item.total}
          </span>
          {item.blocked && item.provider !== null && (
            <Button size="xs" variant="outline" onClick={() => onUnblockProvider(item.provider!)}>
              Unblock provider
            </Button>
          )}
          {!filtering && item.provider !== null && (
            <Order
              label={item.label}
              index={item.providerIndex}
              length={item.namedCount}
              move={(direction) => onMoveProvider(item.provider, direction)}
            />
          )}
          <Checkbox
            aria-label={`All models from ${item.label}`}
            checked={!item.blocked && item.enabled === item.total}
            indeterminate={!item.blocked && item.enabled > 0 && item.enabled < item.total}
            disabled={disabled || item.blocked}
            onCheckedChange={() => onEnabled(item.providerRows, item.enabled !== item.total)}
          />
        </div>
      );
    }
    const { row, rowKind, index, length } = item;
    const fullId = `${row.provider ? `${row.provider}/` : ""}${row.id}`;
    const label = `${row.name} · ${fullId}`;
    const blocked = row.provider !== null && blockedProviders.has(row.provider);
    const providerText = rowKind === "favorite" ? (row.providerName ?? row.provider) : null;
    const displayId = rowKind === "favorite" ? fullId : row.id;
    return (
      <div
        key={item.key}
        role="group"
        aria-label={label}
        className="flex h-8 min-w-0 items-center gap-2 rounded-md px-2 hover:bg-hover"
      >
        <Button
          size="icon-micro"
          variant="ghost"
          aria-label={`Favorite ${label}`}
          aria-pressed={row.favorite}
          disabled={disabled}
          onClick={() => onStar(row)}
        >
          <span className={row.favorite ? "text-status-blocked" : "text-faint"}>
            <Icon name={row.favorite ? "starred" : "star"} size="row" />
          </span>
        </Button>
        <span
          className={`min-w-0 max-w-2/5 truncate text-xs ${row.enabled ? "text-foreground" : "text-muted-foreground"}`}
          title={row.name}
        >
          {row.name}
        </span>
        {providerText != null && (
          <span className="min-w-0 shrink-0 truncate text-caption text-muted-foreground">
            {providerText}
          </span>
        )}
        <code className="min-w-0 flex-1 truncate font-mono text-caption text-faint" title={fullId}>
          {displayId}
        </code>
        {row.configuredDefault && (
          <Badge variant="outline" size="compact">
            Configured default
          </Badge>
        )}
        {!filtering && (
          <Order
            label={rowKind === "favorite" ? `favorite ${label}` : `model ${label}`}
            index={index}
            length={length}
            move={(direction) => {
              if (rowKind === "favorite") onMoveFavorite(row, direction);
              else onMoveModel(row, direction);
            }}
          />
        )}
        <Switch
          aria-label={`Show ${label} in the model picker`}
          checked={row.enabled}
          disabled={disabled || blocked}
          onCheckedChange={(checked) => onEnabled([row], checked)}
        />
      </div>
    );
  };

  return (
    <section
      id="settings-providers-models"
      tabIndex={-1}
      aria-label="Models"
      className="flex min-h-0 flex-1 flex-col gap-2"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <h3 className="m-0 text-body font-label">Models</h3>
        {!targetDisabled && rows.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {count} of {rows.length} enabled
          </span>
        )}
        {!targetDisabled && (
          <div className="ms-auto flex items-center gap-1">
            <Button
              size="xs"
              variant="ghost"
              disabled={!canBulk}
              onClick={() => onEnabled(editable, bulkEnabled)}
            >
              {bulkEnabled ? "Enable all" : "Disable all"}
            </Button>
            {catalogFailed || !catalogLoading ? (
              <IconButton
                size="icon-xs"
                icon="refresh"
                label="Refresh models"
                disabled={checking || disabled}
                onClick={onRefresh}
              />
            ) : null}
          </div>
        )}
      </div>
      {targetDisabled ? (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          Provider is disabled.
        </p>
      ) : (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="w-48">
              <SegmentedControl
                aria-label="Model visibility mode"
                value={mode}
                onValueChange={(value) => {
                  if ((value === "all" || value === "allow") && !disabled) onMode(value);
                }}
              >
                <SegmentedOption value="all" disabled={disabled}>
                  Blocklist
                </SegmentedOption>
                <SegmentedOption value="allow" disabled={disabled}>
                  Allowlist
                </SegmentedOption>
              </SegmentedControl>
            </div>
            <span className="text-xs text-muted-foreground">
              {mode === "all" ? "New models enabled" : "New models disabled"}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input
                aria-label="Find models"
                placeholder="Find models, IDs or providers…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (scrollRef.current) scrollRef.current.scrollTop = 0;
                  setScrollTop(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
                    e.stopPropagation();
                    setQuery("");
                  }
                }}
              />
            </div>
            {providers.length > 1 && (
              <Combobox
                items={["", ...providers.map(providerKey)]}
                value={filter}
                onValueChange={(value) => {
                  setFilter(value ?? "");
                  if (scrollRef.current) scrollRef.current.scrollTop = 0;
                  setScrollTop(0);
                }}
              >
                <ComboboxButton layout="bounded" aria-label="Filter by provider">
                  {filter
                    ? providerLabel(providers.find((p) => providerKey(p) === filter) ?? null)
                    : "All providers"}
                </ComboboxButton>
                <ComboboxContent>
                  <ComboboxList>
                    {(value: string) => (
                      <ComboboxItem key={value} value={value}>
                        {value
                          ? providerLabel(providers.find((p) => providerKey(p) === value) ?? null)
                          : "All providers"}
                      </ComboboxItem>
                    )}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            )}
          </div>
          {!disconnected &&
            (preferencesLoading ? (
              <p role="status" className="m-0 shrink-0 text-xs text-muted-foreground">
                Loading preferences…
              </p>
            ) : preferencesFailure ? (
              <div className="flex shrink-0 items-center gap-2" role="note">
                <p className="m-0 text-xs text-muted-foreground">
                  Could not load model preferences.
                </p>
                <Button size="sm" variant="outline" onClick={preferencesRetry}>
                  Retry
                </Button>
              </div>
            ) : null)}
          {mutationError != null && (
            <div className="flex shrink-0 items-center gap-2" role="alert">
              <FormError>{mutationError.message}</FormError>
              <Button size="sm" variant="outline" onClick={mutationError.retry}>
                Retry
              </Button>
            </div>
          )}
          <div
            ref={scrollRef}
            className="min-h-0 flex-1 overflow-y-auto text-xs text-muted-foreground"
            aria-busy={checking || catalogLoading}
            onScroll={
              virtualized ? (event) => setScrollTop(event.currentTarget.scrollTop) : undefined
            }
          >
            {disconnected ? (
              <p role="status">{catalogStatus ?? "Disconnected. Reconnect to load models."}</p>
            ) : catalogLoading ? (
              <p role="status">Loading models…</p>
            ) : catalogFailed ? (
              <div className="flex items-center gap-2">
                <FormError>{catalogStatus ?? "Could not load models."}</FormError>
                <Button size="xs" variant="outline" disabled={checking} onClick={onRefresh}>
                  Retry
                </Button>
              </div>
            ) : catalogStatus ? (
              <p role="status">{catalogStatus}</p>
            ) : rows.length === 0 ? (
              <p role="status">No models reported for this provider yet.</p>
            ) : null}
            {rows.length > 0 && !visible.length && <p role="status">No models match.</p>}
            {items.length > 0 &&
              (virtualized ? (
                <VirtualWindow totalHeight={totalHeight} offset={renderedItems.topPad}>
                  {renderedItems.slice.map(renderItem)}
                </VirtualWindow>
              ) : (
                <div>{items.map(renderItem)}</div>
              ))}
            {missingRules.length > 0 || missingFavorites.length > 0 ? (
              <details className="mt-2 px-2 text-caption text-muted-foreground">
                <summary>
                  {missingRules.length + missingFavorites.length} entries outside this inventory
                  (kept)
                </summary>
                <div className="flex flex-col gap-1 py-1">
                  {missingFavorites.map((favorite) => (
                    <div
                      key={`favorite:${JSON.stringify([favorite.provider, favorite.id])}`}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="min-w-0 truncate">
                        Favorite · {favorite.provider ? `${favorite.provider}/` : ""}
                        {favorite.id}
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={disabled}
                        onClick={() => onUnstarMissing(favorite)}
                      >
                        Remove favorite
                      </Button>
                    </div>
                  ))}
                  {missingRules.map(({ action, rule }) => (
                    <div
                      key={`${action}:${JSON.stringify(rule)}`}
                      className="flex items-center justify-between gap-2"
                    >
                      <span className="min-w-0 truncate">
                        {action === "allow" ? "Allow" : "Exclude"} ·{" "}
                        {rule.type === "provider"
                          ? `${providerLabel(rule.provider)} (provider)`
                          : `${rule.provider ? `${rule.provider}/` : ""}${rule.id}`}
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={disabled}
                        onClick={() => onRemoveRule(action, rule)}
                      >
                        Remove rule
                      </Button>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
