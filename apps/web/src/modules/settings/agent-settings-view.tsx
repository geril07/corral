import type { AgentKind } from "@corral/protocol/rpc";
import type { ModelPolicy } from "@corral/protocol/models";
import { useEffect, useRef, useState } from "react";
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
  Hint,
  HintGroup,
  Icon,
  IconButton,
  Input,
  SegmentedControl,
  SegmentedOption,
  Switch,
  SortableRow,
  SortableRows,
  TaskDialog,
  useTaskDialogClose,
  useTruncatedText,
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
  availability?: { found?: boolean | undefined; chatDriver?: boolean | undefined } | undefined;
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

function Clipped({ text }: { text: string }) {
  const { observe, clipped } = useTruncatedText(text);
  return (
    <Hint content={clipped ? text : undefined}>
      <span ref={observe} className="block min-w-0 truncate">
        {text}
      </span>
    </Hint>
  );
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
  commandSource,
  onChange,
  onCommit,
  onBlur,
}: {
  value: ProfileDraft;
  kind: AgentKind;
  showDisplayName: boolean;
  autoFocusName?: boolean;
  commandSource?: "default" | "global" | undefined;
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
        <span>
          Command
          {commandSource !== undefined && (
            <span className="ms-2 text-caption text-faint">{commandSource} command</span>
          )}
        </span>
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
  const status = [
    target.availability?.found === undefined
      ? "host unknown"
      : target.availability.found
        ? "found"
        : "not found",
    target.availability?.chatDriver === undefined
      ? "chat unknown"
      : target.availability.chatDriver
        ? "chat driver"
        : "terminal only",
  ].join(" · ");
  return (
    <div key={target.key} className="flex min-w-0 flex-col gap-4 overflow-y-auto p-4">
      <h3 className="m-0 flex shrink-0 items-center gap-2 text-title font-title">
        <AgentIcon kind={target.kind} />
        <Clipped text={target.displayName.trim() || target.name} />
      </h3>
      <p className="m-0 text-caption text-faint">{status}</p>
      <ProfileFields
        value={draft}
        kind={target.kind}
        showDisplayName={target.isProfile === true}
        commandSource={target.commandSource}
        onChange={(patch) => setDraft({ ...draft, ...patch })}
        onCommit={commit}
        onBlur={commit}
      />
      {error !== undefined && <FormError>{error}</FormError>}
      {target.problems !== undefined && target.problems.length > 0 && (
        <div className="flex flex-col gap-1" role="alert">
          {target.problems.map((problem) => (
            <FormError key={problem}>{problem}</FormError>
          ))}
        </div>
      )}
      {target.enabled !== undefined && (
        <span className="sr-only">{target.enabled ? "enabled" : "disabled"}</span>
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
              return (
                <SortableRow key={entry.key} id={entry.key} label={name} selected={selected}>
                  <Button
                    id={`settings-provider-${entry.key}`}
                    variant="activity"
                    layout="agent"
                    aria-current={selected || undefined}
                    onClick={() => onSelect(entry.key)}
                  >
                    <AgentIcon kind={entry.kind} />
                    <span className={`min-w-0 ${entry.enabled ? "text-foreground" : "text-faint"}`}>
                      <Clipped text={name} />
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

export function AgentModels({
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
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtering = terms.length > 0 || filter !== "";
  const providerLabel = (provider: string | null) =>
    rows.find((row) => row.provider === provider)?.providerName ?? provider ?? "Other";
  const providerKey = (provider: string | null) => JSON.stringify(provider);
  const visible = rows.filter(
    (row) =>
      (filter === "" || providerKey(row.provider) === filter) &&
      terms.every((term) =>
        `${row.name} ${row.providerName ?? ""} ${row.provider ?? ""}/${row.id}`
          .toLowerCase()
          .includes(term),
      ),
  );
  const favorites = visible.filter((row) => row.favorite);
  const allFavorites = rows.filter((row) => row.favorite);
  const count = rows.filter((row) => row.enabled).length;
  const editable = rows.filter(
    (row) =>
      !policy.deny.some((rule) => rule.type === "provider" && rule.provider === row.provider),
  );
  const enabledEditable = editable.filter((row) => row.enabled).length;
  const bulkEnabled = enabledEditable === 0;
  const canBulk = ready && editable.length > 0;
  const disabled = !ready;
  const blockingRun = (provider: string | null) =>
    policy.deny.some((rule) => rule.type === "provider" && rule.provider === provider);
  const renderRows = (
    list: readonly ModelRow[],
    all: readonly ModelRow[],
    kind: "favorite" | "model",
  ) =>
    list.map((row) => {
      const id = `${row.provider ? `${row.provider}/` : ""}${row.id}`;
      const label = `${row.name} · ${id}`;
      const index = all.indexOf(row);
      const blocked = row.provider !== null && blockingRun(row.provider);
      const providerText = row.providerName ?? row.provider;
      return (
        <div
          key={id}
          role="group"
          aria-label={label}
          className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-hover"
        >
          <Hint content={row.favorite ? "Remove from favorites" : "Add to favorites"}>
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
          </Hint>
          <span
            className={`min-w-0 max-w-2/5 text-xs ${row.enabled ? "text-foreground" : "text-muted-foreground"}`}
          >
            <Clipped text={row.name} />
          </span>
          {providerText != null && (
            <span className="min-w-0 text-caption text-muted-foreground">
              <Clipped text={providerText} />
            </span>
          )}
          <code className="min-w-0 flex-1 font-mono text-caption text-faint">
            <Clipped text={id} />
          </code>
          {row.configuredDefault && (
            <Badge variant="outline" size="compact">
              Configured default
            </Badge>
          )}
          {!filtering && (
            <Order
              label={kind === "favorite" ? `favorite ${label}` : `model ${label}`}
              index={index}
              length={all.length}
              move={(direction) => {
                if (kind === "favorite") onMoveFavorite(row, direction);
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
    });

  return (
    <section
      id="settings-providers-models"
      tabIndex={-1}
      aria-label="Models"
      className="flex min-h-48 flex-1 flex-col gap-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-body font-label">Models</h3>
        {rows.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {count} of {rows.length} enabled
          </span>
        )}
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
      </div>
      <div className="flex flex-wrap items-center gap-2">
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
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            aria-label="Find models"
            placeholder="Find models, IDs or providers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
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
            onValueChange={(value) => setFilter(value ?? "")}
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
      {preferencesLoading ? (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          Loading preferences…
        </p>
      ) : preferencesFailure ? (
        <div className="flex items-center gap-2" role="note">
          <p className="m-0 text-xs text-muted-foreground">Could not load model preferences.</p>
          <Button size="sm" variant="outline" onClick={preferencesRetry}>
            Retry
          </Button>
        </div>
      ) : null}
      {mutationError != null && (
        <div className="flex items-center gap-2" role="alert">
          <FormError>{mutationError.message}</FormError>
          <Button size="sm" variant="outline" onClick={mutationError.retry}>
            Retry
          </Button>
        </div>
      )}
      <div
        className="min-h-16 flex-1 overflow-y-auto overscroll-contain text-xs text-muted-foreground"
        aria-busy={checking || catalogLoading}
      >
        {catalogLoading ? (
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
        <HintGroup>
          {favorites.length > 0 && (
            <>
              <div className="px-2 py-2 text-caption text-faint">Favorites</div>
              {renderRows(favorites, allFavorites, "favorite")}
            </>
          )}
          {providers.map((provider) => {
            const providerRows = rows.filter((row) => row.provider === provider);
            const all = providerRows.filter((row) => !row.favorite);
            const list = visible.filter((row) => row.provider === provider && !row.favorite);
            if (!list.length && (filtering || !all.length)) return null;
            const enabled = providerRows.filter((row) => row.enabled).length;
            const label = providerLabel(provider);
            const blocked = blockingRun(provider);
            const namedProviders = providers.filter((entry) => entry !== null);
            const providerIndex = provider === null ? -1 : namedProviders.indexOf(provider);
            return (
              <div key={providerKey(provider)} className="mt-2 border-t border-border">
                <div className="flex items-center gap-2 px-2 py-2 text-caption">
                  <span className="min-w-0 flex-1">
                    <Clipped text={label} />
                  </span>
                  <span>
                    {enabled}/{providerRows.length}
                  </span>
                  {blocked && provider !== null && (
                    <Button size="xs" variant="outline" onClick={() => onUnblockProvider(provider)}>
                      Unblock provider
                    </Button>
                  )}
                  {!filtering && provider !== null && (
                    <Order
                      label={label}
                      index={providerIndex}
                      length={namedProviders.length}
                      move={(direction) => onMoveProvider(provider, direction)}
                    />
                  )}
                  <Hint content={enabled === providerRows.length ? "Disable all" : "Enable all"}>
                    <Checkbox
                      aria-label={`All models from ${label}`}
                      checked={!blocked && enabled === providerRows.length}
                      indeterminate={!blocked && enabled > 0 && enabled < providerRows.length}
                      disabled={disabled || blocked}
                      onCheckedChange={() =>
                        onEnabled(providerRows, enabled !== providerRows.length)
                      }
                    />
                  </Hint>
                </div>
                {renderRows(list, all, "model")}
              </div>
            );
          })}
        </HintGroup>
        {missingRules.length > 0 || missingFavorites.length > 0 ? (
          <details className="mt-2 px-2 text-caption text-muted-foreground">
            <summary>
              {missingRules.length + missingFavorites.length} entries outside this inventory (kept)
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
    </section>
  );
}
