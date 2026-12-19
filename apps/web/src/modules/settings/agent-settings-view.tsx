import type { AgentKind } from "@corral/protocol/rpc";
import type { ModelPolicy } from "@corral/protocol/models";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AccentColorPicker,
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
  DisclosureIcon,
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

export type VariableSource = "Value" | "Server variable" | "Stored secret";

export interface VariableDraft {
  key: string;
  target: string;
  source: VariableSource;
  reference: string;
  value?: string | undefined;
  hasStoredValue?: boolean | undefined;
}

export interface ProfileDraft {
  displayName: string;
  accentColor: string | null;
  command: string;
  args: string;
  variables?: readonly VariableDraft[] | undefined;
}

export interface FieldErrorMap {
  displayName?: string | undefined;
  command?: string | undefined;
  args?: string | undefined;
  variables?: string | undefined;
  general?: string | undefined;
}

export interface AgentProblem {
  path: string;
  message: string;
}

export interface AgentTarget {
  key: string;
  kind: AgentKind;
  name: string;
  displayName: string;
  accentColor?: string | null | undefined;
  command: string;
  commandSource?: "default" | "global" | undefined;
  args?: string | undefined;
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
  problems?: readonly AgentProblem[] | undefined;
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

function variableRowComplete(row: VariableDraft): boolean {
  const target = row.target.trim();
  if (target === "") return false;
  if (row.source === "Value") {
    return row.hasStoredValue === true || (row.value !== undefined && row.value !== "");
  }
  return row.reference.trim() !== "";
}

function variableRowBlank(row: VariableDraft): boolean {
  return (
    row.target.trim() === "" &&
    row.reference.trim() === "" &&
    (row.value === undefined || row.value === "") &&
    row.hasStoredValue !== true
  );
}

function draftValid(draft: ProfileDraft, requireName = true): boolean {
  return (
    (!requireName || draft.displayName.trim() !== "") &&
    (draft.variables ?? []).every((row) => variableRowBlank(row) || variableRowComplete(row))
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
    accentColor: null,
    command: "",
    args: "",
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
        <AgentIcon
          kind={kind}
          accentColor={draft.accentColor}
          badgeLabel={draft.displayName.trim() || agents.find((agent) => agent.kind === kind)?.name}
          showBadge={draft.displayName.trim() !== "" || draft.accentColor !== null}
        />
        {agents.find((agent) => agent.kind === kind)?.name}
      </div>
      <ProfileFields
        value={draft}
        kind={kind}
        defaultName={agents.find((agent) => agent.kind === kind)?.name ?? kind}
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

const VARIABLE_SOURCES: readonly VariableSource[] = ["Value", "Server variable", "Stored secret"];

function EnvironmentEditor({
  label = "Environment",
  variables,
  error,
  onChange,
  onCommit,
  onBlur,
}: {
  label?: string;
  variables: readonly VariableDraft[];
  error?: string | undefined;
  onChange: (next: readonly VariableDraft[]) => void;
  onCommit?: (next: readonly VariableDraft[]) => void;
  onBlur?: (next: readonly VariableDraft[]) => void;
}) {
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(() => new Set());
  const updateVariable = (key: string, patch: Partial<VariableDraft>, commit = false) => {
    const next = variables.map((row) => (row.key === key ? { ...row, ...patch } : row));
    if (commit) onCommit?.(next);
    else onChange(next);
  };
  return (
    <div className="flex flex-col gap-2 py-2">
      <div className="flex items-center justify-between gap-3 text-body">
        <span>{label}</span>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() =>
            onChange([
              ...variables,
              {
                key: crypto.randomUUID(),
                target: "",
                source: "Value",
                reference: "",
                value: "",
              },
            ])
          }
        >
          <Icon name="add" size="row" /> Add variable
        </Button>
      </div>
      {variables.map((row, index) => {
        const isRevealed = revealed.has(row.key);
        return (
          <div key={row.key} className="flex flex-wrap items-center gap-1.5">
            <div className="min-w-36 flex-1">
              <Input
                aria-label={`Variable name ${index + 1}`}
                placeholder="VARIABLE_NAME"
                spellCheck={false}
                value={row.target}
                onChange={(e) => updateVariable(row.key, { target: e.target.value })}
                onBlur={() => onBlur?.(variables)}
              />
            </div>
            <Combobox
              items={VARIABLE_SOURCES}
              value={row.source}
              onValueChange={(source) => {
                if (
                  source === "Value" ||
                  source === "Server variable" ||
                  source === "Stored secret"
                ) {
                  updateVariable(
                    row.key,
                    {
                      source,
                      reference: source === "Value" ? row.reference : "",
                      value: source === "Value" ? "" : undefined,
                    },
                    false,
                  );
                }
              }}
            >
              <ComboboxButton aria-label={`Variable source ${index + 1}`}>
                {row.source}
              </ComboboxButton>
              <ComboboxContent>
                <ComboboxList>
                  {(item: VariableSource) => (
                    <ComboboxItem key={item} value={item}>
                      {item}
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
            {row.source === "Value" ? (
              <div className="flex min-w-44 flex-1 items-center gap-1">
                <Input
                  type={isRevealed ? "text" : "password"}
                  aria-label={`Variable value ${index + 1}`}
                  placeholder={row.hasStoredValue ? "Saved (enter to replace)" : "Value"}
                  spellCheck={false}
                  autoComplete="off"
                  value={row.value ?? ""}
                  onChange={(e) => updateVariable(row.key, { value: e.target.value })}
                  onBlur={() => onBlur?.(variables)}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    setRevealed((prev) => {
                      const next = new Set(prev);
                      if (next.has(row.key)) next.delete(row.key);
                      else next.add(row.key);
                      return next;
                    })
                  }
                >
                  {isRevealed ? "Hide" : "Show"}
                </Button>
              </div>
            ) : (
              <div className="min-w-44 flex-1">
                <Input
                  aria-label={`${row.source} name ${index + 1}`}
                  placeholder={`${row.source} name`}
                  spellCheck={false}
                  value={row.reference}
                  onChange={(e) => updateVariable(row.key, { reference: e.target.value })}
                  onBlur={() => onBlur?.(variables)}
                />
              </div>
            )}
            <IconButton
              type="button"
              icon="close"
              size="icon-xs"
              label={`Remove variable ${row.target || index + 1}`}
              onClick={() => {
                const next = variables.filter((item) => item.key !== row.key);
                onCommit?.(next);
              }}
            />
          </div>
        );
      })}
      {error !== undefined && <FormError>{error}</FormError>}
    </div>
  );
}

function ProfileFields({
  value,
  kind,
  defaultName,
  autoFocusName,
  errors,
  onChange,
  onCommitField,
}: {
  value: ProfileDraft;
  kind: AgentKind;
  defaultName: string;
  autoFocusName?: boolean;
  errors?: FieldErrorMap | undefined;
  onChange: (patch: Partial<ProfileDraft>) => void;
  onCommitField?: <K extends keyof ProfileDraft>(field: K, fieldValue: ProfileDraft[K]) => void;
}) {
  const variables = value.variables ?? [];
  return (
    <div className="shrink-0 divide-y divide-border border-b border-border">
      <div className="flex flex-col gap-1 py-2 text-body">
        <div className="flex items-center justify-between gap-3">
          <span className="shrink-0">Display name</span>
          <div className="flex w-3/5 items-center gap-2">
            <Input
              autoFocus={autoFocusName}
              aria-label="Display name"
              placeholder={defaultName}
              value={value.displayName}
              onChange={(e) => onChange({ displayName: e.target.value })}
              onBlur={(e) => onCommitField?.("displayName", e.target.value)}
            />
            <AccentColorPicker
              value={value.accentColor}
              onChange={(accentColor) => {
                onChange({ accentColor });
                onCommitField?.("accentColor", accentColor);
              }}
            />
          </div>
        </div>
        {errors?.displayName !== undefined && (
          <div className="ms-auto w-3/5">
            <FormError>{errors.displayName}</FormError>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1 py-2 text-body">
        <div className="flex items-center justify-between gap-3">
          <span className="shrink-0">Command</span>
          <span className="w-3/5">
            <Input
              aria-label="Command"
              placeholder={`/path/to/${kind}`}
              value={value.command}
              spellCheck={false}
              onChange={(e) => onChange({ command: e.target.value })}
              onBlur={(e) => onCommitField?.("command", e.target.value)}
            />
          </span>
        </div>
        {errors?.command !== undefined && (
          <div className="ms-auto w-3/5">
            <FormError>{errors.command}</FormError>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1 py-2 text-body">
        <div className="flex items-center justify-between gap-3">
          <span className="shrink-0">Launch arguments</span>
          <span className="w-3/5">
            <Input
              aria-label="Launch arguments"
              placeholder="Optional CLI flags"
              value={value.args}
              spellCheck={false}
              onChange={(e) => onChange({ args: e.target.value })}
              onBlur={(e) => onCommitField?.("args", e.target.value)}
            />
          </span>
        </div>
        {errors?.args !== undefined && (
          <div className="ms-auto w-3/5">
            <FormError>{errors.args}</FormError>
          </div>
        )}
      </div>
      <EnvironmentEditor
        variables={variables}
        error={errors?.variables}
        onChange={(nextVariables) => onChange({ variables: nextVariables })}
        onCommit={(nextVariables) => {
          onChange({ variables: nextVariables });
          onCommitField?.("variables", nextVariables);
        }}
        onBlur={(nextVariables) => onCommitField?.("variables", nextVariables)}
      />
    </div>
  );
}

function draftOf(target: AgentTarget): ProfileDraft {
  return {
    displayName: target.displayName,
    accentColor: target.accentColor ?? null,
    command: target.command,
    args: target.args ?? "",
    variables: target.variables ?? [],
  };
}

function SharedEnvironmentPanel({
  variables,
  problems,
  onSave,
}: {
  variables: readonly VariableDraft[];
  problems?: readonly string[] | undefined;
  onSave: (variables: readonly VariableDraft[]) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const signature = JSON.stringify(variables);
  const [draft, setDraft] = useState<readonly VariableDraft[]>(variables);
  const [error, setError] = useState<string>();
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    setDraft(variables);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- signature captures the saved variable contents.
  }, [signature]);

  const commit = (next: readonly VariableDraft[]) => {
    setDraft(next);
    const nonBlank = next.filter((row) => !variableRowBlank(row));
    if (!nonBlank.every(variableRowComplete)) return;
    if (JSON.stringify(next) === signature) return;
    setError(undefined);
    queue.current = queue.current
      .then(() => onSave(nonBlank))
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason));
      });
  };

  const count = variables.length;
  return (
    <div className="shrink-0 rounded-lg border border-border bg-layer-01">
      <Button
        type="button"
        variant="ghost"
        layout="navigation"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="flex flex-1 items-center justify-between gap-2 text-body">
          <span className="flex items-center gap-2 font-label">
            <DisclosureIcon open={open} />
            Shared environment
          </span>
          {count > 0 && <span className="text-caption text-muted-foreground">{count}</span>}
        </span>
      </Button>
      {open && (
        <div className="border-t border-border px-3 pb-2">
          <EnvironmentEditor
            label="Variables"
            variables={draft}
            error={error}
            onChange={(next) => {
              setDraft(next);
              setError(undefined);
            }}
            onCommit={commit}
            onBlur={commit}
          />
          {problems !== undefined && problems.length > 0 && (
            <div className="flex flex-col gap-1" role="alert">
              {problems.map((problem) => (
                <FormError key={problem}>{problem}</FormError>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function problemField(path: string): keyof FieldErrorMap {
  if (path.endsWith(".command")) return "command";
  if (path.endsWith(".args") || path.includes(".args.")) return "args";
  if (path.endsWith(".env") || path.includes(".env.")) return "variables";
  if (path.endsWith(".displayName") || path.endsWith(".accentColor") || path.endsWith(".name")) {
    return "displayName";
  }
  return "general";
}

function AgentDetail({
  target,
  hasSiblings,
  onSave,
  children,
}: {
  target: AgentTarget;
  hasSiblings: boolean;
  onSave: (target: AgentTarget, patch: Partial<ProfileDraft>) => Promise<void>;
  children: React.ReactNode;
}) {
  const snapshot = draftOf(target);
  const signature = JSON.stringify(snapshot);
  const [draft, setDraft] = useState<ProfileDraft>(snapshot);
  const [fieldErrors, setFieldErrors] = useState<FieldErrorMap>({});
  const queue = useRef(Promise.resolve());
  useEffect(() => {
    setDraft(draftOf(target));
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- signature captures the target's saved editable content.
  }, [signature]);

  const commitField = <K extends keyof ProfileDraft>(field: K, fieldValue: ProfileDraft[K]) => {
    const errorKey: keyof FieldErrorMap = field === "accentColor" ? "displayName" : field;
    let patch: Partial<ProfileDraft>;
    let comparable: unknown = fieldValue;
    if (field === "displayName" && target.isProfile === true) {
      if (typeof fieldValue === "string" && fieldValue.trim() === "") return;
    }
    if (field === "variables") {
      const list = (fieldValue as readonly VariableDraft[] | undefined) ?? [];
      const nonBlank = list.filter((row) => !variableRowBlank(row));
      if (!nonBlank.every(variableRowComplete)) return;
      comparable = nonBlank;
      patch = { variables: nonBlank };
    } else {
      patch = { [field]: fieldValue };
    }
    if (JSON.stringify(comparable) === JSON.stringify(snapshot[field])) {
      setFieldErrors((prev) => ({ ...prev, [errorKey]: undefined }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, [errorKey]: undefined }));
    queue.current = queue.current
      .then(() => onSave(target, patch))
      .catch((reason: unknown) => {
        const message = reason instanceof Error ? reason.message : String(reason);
        setFieldErrors((prev) => ({ ...prev, [errorKey]: message }));
      });
  };

  const mergedErrors: FieldErrorMap = { ...fieldErrors };
  for (const problem of target.problems ?? []) {
    const field = problemField(problem.path);
    mergedErrors[field] ??= problem.message;
  }

  const title = draft.displayName.trim() || target.name;
  const status = providerStatus(target);
  const version = target.availability?.version;
  return (
    <div className="agent-settings-detail flex min-w-0 flex-col gap-3 p-4">
      <div className="flex shrink-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <AgentIcon
            kind={target.kind}
            accentColor={draft.accentColor}
            badgeLabel={title}
            showBadge={hasSiblings || Boolean(draft.accentColor)}
          />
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
        defaultName={target.name}
        errors={mergedErrors}
        onChange={(patch) => {
          setDraft((prev) => ({ ...prev, ...patch }));
          setFieldErrors((prev) => {
            const next = { ...prev };
            if ("displayName" in patch || "accentColor" in patch) next.displayName = undefined;
            if ("command" in patch) next.command = undefined;
            if ("args" in patch) next.args = undefined;
            if ("variables" in patch) next.variables = undefined;
            return next;
          });
        }}
        onCommitField={commitField}
      />
      {mergedErrors.general !== undefined && <FormError>{mergedErrors.general}</FormError>}
      {children}
    </div>
  );
}

export function AgentSettingsView({
  targets,
  target,
  sharedVariables,
  sharedEnvProblems,
  onSaveSharedEnv,
  onSelect,
  onReorder,
  onToggleEnabled,
  onSave,
  children,
}: {
  targets: readonly AgentTarget[];
  target: AgentTarget;
  sharedVariables?: readonly VariableDraft[] | undefined;
  sharedEnvProblems?: readonly string[] | undefined;
  onSaveSharedEnv?: (variables: readonly VariableDraft[]) => Promise<void>;
  onSelect: (key: string) => void;
  onReorder: (from: number, to: number) => void;
  onToggleEnabled: (target: AgentTarget, enabled: boolean) => Promise<void>;
  onSave: (target: AgentTarget, patch: Partial<ProfileDraft>) => Promise<void>;
  children: React.ReactNode;
}) {
  const kindCounts = useMemo(() => {
    const counts = new Map<AgentKind, number>();
    for (const entry of targets) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
    return counts;
  }, [targets]);
  return (
    <div className="agent-settings-layout flex flex-col gap-3">
      {sharedVariables !== undefined && onSaveSharedEnv !== undefined && (
        <SharedEnvironmentPanel
          variables={sharedVariables}
          problems={sharedEnvProblems}
          onSave={onSaveSharedEnv}
        />
      )}
      <div className="agent-settings-grid">
        <nav aria-label="Providers" className="agent-settings-targets min-w-0">
          <SortableRows ids={targets.map((entry) => entry.key)} onReorder={onReorder}>
            {targets.map((entry) => {
              const name = entry.displayName.trim() || entry.name;
              const selected = target.key === entry.key;
              const status = providerStatus(entry);
              const version = entry.availability?.version;
              const hasSiblings = (kindCounts.get(entry.kind) ?? 0) > 1;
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
                    <AgentIcon
                      kind={entry.kind}
                      accentColor={entry.accentColor}
                      badgeLabel={name}
                      showBadge={hasSiblings || Boolean(entry.accentColor)}
                    />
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
        <AgentDetail
          key={target.key}
          target={target}
          hasSiblings={(kindCounts.get(target.kind) ?? 0) > 1}
          onSave={onSave}
        >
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
