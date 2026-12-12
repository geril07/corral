import type { ChatModel } from "@corral/protocol/chat";
import {
  modelKey,
  modelScopeKey,
  modelVisible,
  orderModels,
  type ModelContext,
  type ModelScope,
} from "@corral/protocol/models";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import {
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxSearch,
  FormError,
  ModelPicker,
} from "../../common/ui/index.ts";
import { useCorralClient } from "../connection/index.ts";
import { useConfig } from "../keymap/index.ts";
import { AgentKind, taskSettingsFor } from "@corral/protocol/config";
import type { Project } from "@corral/protocol/rpc";
import { ProjectOption, projectOptionLabel } from "../projects/index.ts";
// launch-choice is a leaf that imports no settings, so this avoids a settings/index cycle.
// oxlint-disable-next-line import/no-restricted-imports -- avoids a settings/index cycle
import { configuredDefaultRow } from "../sessions/launch-choice.ts";
import { useModelCatalog } from "./model-catalog.ts";
import { modelFooterText } from "./model-footer.ts";
import { useModelPolicyDraft } from "./use-model-policy-draft.ts";
import { MissingRules, ModelPolicyList } from "./model-policy-list.tsx";

const HOME = "server-home";

/** The configured default is resolved through the selected catalog workspace, not a cache. */
function contextProjectPath(
  context: ModelContext,
  projects: readonly Project[],
): string | undefined {
  if (context.projectId !== undefined)
    return projects.find((project) => project.id === context.projectId)?.path;
  return "";
}

export function ModelManagement({
  active,
  onDirty,
  onBusy,
}: {
  active: boolean;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const client = useCorralClient();
  const config = useConfig();
  const projects = useSyncExternalStore(
    client.projects.subscribe,
    client.projects.getSnapshot,
  ).projects;
  const [scope, setScope] = useState<ModelScope>(() => ({ kind: "pi", profileId: null }));
  const [context, setContext] = useState<ModelContext>({});
  const [dirty, setDirty] = useState(false);
  const profile = config.profiles.find((p) => p.id === scope.profileId && p.agent === scope.kind);
  const inventory = useModelCatalog(
    { scope, context, ...(profile ? { expectedProfileRevision: profile.revision } : {}) },
    active,
  );
  const projectPath = contextProjectPath(context, projects);
  const configuredDefault =
    inventory.catalog && projectPath !== undefined
      ? configuredDefaultRow(
          scope,
          taskSettingsFor(config.config, projectPath),
          config.profiles,
          config.config.agents,
          inventory.catalog.models,
        )
      : undefined;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <ModelToolbar
        projects={projects}
        scope={scope}
        setScope={setScope}
        context={context}
        setContext={setContext}
        dirty={dirty}
      />
      <ModelPolicyEditor
        key={modelScopeKey(scope)}
        scope={scope}
        catalog={inventory.catalog?.models ?? []}
        status={[
          inventory.disconnected
            ? "Disconnected. Reconnect to load models."
            : inventory.catalog === undefined
              ? "Loading native models…"
              : null,
          inventory.catalog?.message,
        ]
          .filter(Boolean)
          .join(" ")}
        catalogFailed={
          inventory.catalog?.status === "error" || inventory.catalog?.status === "stale"
        }
        loaded={inventory.catalog !== undefined}
        configuredDefault={configuredDefault}
        refreshing={inventory.refreshing || inventory.loading}
        refresh={inventory.refresh}
        onBusy={onBusy}
        onDirty={(value) => {
          setDirty(value);
          onDirty(value);
        }}
      />
    </div>
  );
}

function ModelToolbar({
  projects,
  scope,
  setScope,
  context,
  setContext,
  dirty,
}: {
  projects: readonly Project[];
  scope: ModelScope;
  setScope: (scope: ModelScope) => void;
  context: ModelContext;
  setContext: (context: ModelContext) => void;
  dirty: boolean;
}) {
  const config = useConfig();
  const options = [
    ...AgentKind.options
      .filter((kind) => kind !== "acp")
      .map((kind) => ({ scope: { kind, profileId: null }, name: kind })),
    ...config.profiles.map((profile) => ({
      scope: { kind: profile.agent, profileId: profile.id },
      name: profile.name,
    })),
  ];
  const [switchError, setSwitchError] = useState(false);
  const option = options.find((o) => modelScopeKey(o.scope) === modelScopeKey(scope));
  const changeScope = (key: string | null) => {
    if (dirty) {
      setSwitchError(true);
      return;
    }
    const choice = options.find((o) => modelScopeKey(o.scope) === key);
    if (choice) {
      setScope(choice.scope);
      setSwitchError(false);
    }
  };
  const workspaceItems = [HOME, ...projects.map((p) => p.id)];
  const workspaceLabel = (id: string) => {
    if (id === HOME) return "Server home";
    const project = projects.find((p) => p.id === id);
    return project ? projectOptionLabel(project) : id;
  };
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Combobox
          items={options.map((o) => modelScopeKey(o.scope))}
          value={modelScopeKey(scope)}
          onValueChange={changeScope}
        >
          <ComboboxButton layout="bounded" aria-label="Model tool/profile">
            {option?.name ?? scope.profileId ?? scope.kind}
          </ComboboxButton>
          <ComboboxContent>
            <ComboboxList>
              {options.map((o) => {
                const key = modelScopeKey(o.scope);
                return (
                  <ComboboxItem key={key} value={key}>
                    {o.scope.kind} · {o.name}
                  </ComboboxItem>
                );
              })}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
        <Combobox
          items={workspaceItems}
          value={context.projectId ?? HOME}
          onValueChange={(id) => {
            if (id) setContext(id === HOME ? {} : { projectId: id });
          }}
          autoHighlight
          itemToStringLabel={workspaceLabel}
          filter={(id, query) =>
            workspaceLabel(id).toLocaleLowerCase().includes(query.toLocaleLowerCase())
          }
        >
          <ComboboxButton layout="bounded" aria-label="Catalog workspace">
            {projects.find((p) => p.id === context.projectId)?.name ?? "Server home"}
          </ComboboxButton>
          <ComboboxContent>
            <ComboboxSearch aria-label="Search workspaces" placeholder="Search workspaces…" />
            <ComboboxEmpty>No matching workspace.</ComboboxEmpty>
            <ComboboxList>
              {(id: string) => {
                if (id === HOME)
                  return (
                    <ComboboxItem key={id} value={HOME}>
                      Server home
                    </ComboboxItem>
                  );
                const project = projects.find((p) => p.id === id);
                if (!project) return null;
                return (
                  <ComboboxItem key={id} value={id} aria-label={projectOptionLabel(project)}>
                    <ProjectOption project={project} />
                  </ComboboxItem>
                );
              }}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </div>
      <p className="m-0 shrink-0 text-xs text-muted-foreground">
        Shared per tool/profile. Menu visibility, not permissions. Discovery may load native
        plugins; no prompt is sent. Corral does not edit native config.
      </p>
      {switchError && dirty && (
        <FormError>Save or discard the draft before editing another profile.</FormError>
      )}
    </>
  );
}
function ModelPolicyEditor({
  scope,
  catalog,
  loaded,
  status,
  configuredDefault,
  catalogFailed,
  refreshing,
  refresh,
  onDirty,
  onBusy,
}: {
  scope: ModelScope;
  catalog: readonly ChatModel[];
  loaded: boolean;
  status: string;
  configuredDefault?: ChatModel | undefined;
  catalogFailed: boolean;
  refreshing: boolean;
  refresh: () => void;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const {
    latest,
    base,
    policy,
    setPolicy,
    dirty,
    stale,
    save: submit,
    discard,
    busy,
    failed,
  } = useModelPolicyDraft(scope, onDirty, onBusy);
  const [retrying, setRetrying] = useState(false);
  const [retryFrom, setRetryFrom] = useState(latest.failure);
  const [retryFromSnapshot, setRetryFromSnapshot] = useState(latest.snapshot);
  const [preview, setPreview] = useState(false);
  const previewButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const statusLine = useRef<HTMLSpanElement>(null);
  const returnFocus = useRef(false);
  const retryFocus = useRef(false);
  const conflictReason = useId();
  const hidesConfiguredDefault =
    configuredDefault !== undefined &&
    dirty &&
    modelVisible(base.policy, configuredDefault) &&
    !modelVisible(policy, configuredDefault);
  // A retry settles on a delivered snapshot or a new refusal, never on `loaded` alone: a loaded
  // snapshot outlives the refusal that Retry clears synchronously.
  if (
    retrying &&
    ((latest.failure !== undefined && latest.failure !== retryFrom) ||
      (latest.failure === undefined && latest.snapshot !== retryFromSnapshot))
  )
    setRetrying(false);
  const visible = orderModels(
    policy,
    catalog.filter((model) => modelVisible(policy, model)),
  );
  const save = () => {
    if (document.activeElement === saveButton.current) returnFocus.current = true;
    return submit();
  };
  // Disabling Save for the request drops the keyboard to the body, so return it to the outcome
  // (or to Save when the request failed) unless the user moved it while the save was in flight.
  useEffect(() => {
    const target = returnFocus.current;
    if (!target || busy) return;
    returnFocus.current = false;
    if (document.activeElement !== document.body) return;
    const saveTarget = saveButton.current;
    (!dirty || !saveTarget || saveTarget.disabled ? statusLine.current : saveTarget)?.focus();
  }, [busy, dirty]);
  const retryPreferences = () => {
    if (retrying) return;
    retryFocus.current = document.activeElement === retryButton.current;
    setRetryFrom(latest.failure);
    setRetryFromSnapshot(latest.snapshot);
    setRetrying(true);
    latest.retry();
  };
  // The answer removes or replaces the Retry control. Return the keyboard only while it still owns
  // focus: a user who moved to Find models, Preview or the rail keeps that focus.
  useEffect(() => {
    if (retrying || !retryFocus.current) return;
    retryFocus.current = false;
    (latest.failure ? retryButton.current : statusLine.current)?.focus();
  }, [retrying, latest.failure]);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-label="Model visibility editor">
      {(latest.failure || retrying) && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2"
          role="note"
          aria-busy={retrying}
        >
          <p className="m-0 text-xs text-muted-foreground">
            {retrying
              ? "Retrying model preferences…"
              : latest.loaded
                ? "Model preferences stopped updating. The server refused the watch."
                : "Model preferences did not load. The server refused the watch."}
          </p>
          <Button
            ref={retryButton}
            size="sm"
            variant="outline"
            onFocus={() => {
              retryFocus.current = true;
            }}
            onBlur={() => {
              retryFocus.current = false;
            }}
            onClick={retryPreferences}
          >
            Retry
          </Button>
        </div>
      )}
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2"
        role="group"
        aria-label="Model visibility mode"
      >
        <div className="flex flex-wrap gap-1">
          <Button
            size="sm"
            variant={policy.mode === "all" ? "secondary" : "ghost"}
            aria-pressed={policy.mode === "all"}
            disabled={busy || !latest.loaded}
            onClick={() => setPolicy({ ...policy, mode: "all" })}
          >
            All except…
          </Button>
          <Button
            size="sm"
            variant={policy.mode === "allow" ? "secondary" : "ghost"}
            aria-pressed={policy.mode === "allow"}
            disabled={busy || !latest.loaded}
            onClick={() => setPolicy({ ...policy, mode: "allow" })}
          >
            Only selected
          </Button>
        </div>
        <span className="text-xs text-muted-foreground" aria-label="Visible model count">
          {visible.length} of {catalog.length} visible
        </span>
      </div>
      <p className="m-0 shrink-0 text-xs text-muted-foreground">
        {policy.mode === "allow"
          ? "New models stay hidden unless their provider is allowed. Selecting individual models does not allow future siblings."
          : "New models appear unless their provider or exact ID is excluded."}{" "}
        Exclusions win.
      </p>
      <ModelPolicyList
        catalog={catalog}
        loaded={loaded}
        status={status}
        configuredDefault={configuredDefault}
        failed={catalogFailed}
        refreshing={refreshing}
        refresh={refresh}
        policy={policy}
        setPolicy={setPolicy}
        disabled={busy || !latest.loaded}
        visibleCount={visible.length}
      />
      <MissingRules catalog={catalog} policy={policy} setPolicy={setPolicy} busy={busy} />
      {failed && (
        <FormError>
          Could not save. Your draft is intact. If another client changed these preferences, load
          the latest version before retrying.
        </FormError>
      )}
      {stale && (
        <FormError id={conflictReason}>
          Changed in another client. Your draft is kept, but Save is unavailable. Discard loads the
          latest version and drops the draft.
        </FormError>
      )}
      <div className="sticky bottom-0 z-10 flex shrink-0 flex-col gap-2 bg-popover">
        {hidesConfiguredDefault && (
          <p className="m-0 text-xs text-muted-foreground">
            The configured default is hidden by this draft's model filter; it is not changed.
          </p>
        )}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
          <span
            ref={statusLine}
            role="status"
            tabIndex={-1}
            className="rounded-sm text-xs text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
          >
            {modelFooterText({
              busy,
              dirty,
              loaded: latest.loaded,
              failed: latest.failure !== undefined,
              revision: base.revision,
            })}
          </span>
          <div className="flex flex-wrap gap-1">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !latest.loaded}
              onClick={() => setPolicy({ ...policy, mode: "allow", allow: [] })}
            >
              Hide all
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !latest.loaded}
              onClick={() => setPolicy({ ...policy, mode: "all", allow: [], deny: [] })}
            >
              Show all
            </Button>
            <Button
              ref={previewButton}
              size="sm"
              variant="outline"
              onClick={() => setPreview(true)}
            >
              Preview
            </Button>
            <Button size="sm" variant="ghost" disabled={!dirty || busy} onClick={discard}>
              Discard
            </Button>
            <Button
              ref={saveButton}
              size="sm"
              disabled={!dirty || busy || !latest.loaded || stale}
              aria-describedby={stale ? conflictReason : undefined}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        </div>
      </div>
      {preview && (
        <ModelPicker
          title="Model visibility preview"
          instances={[
            { key: modelScopeKey(scope), kind: scope.kind, name: scope.profileId ?? scope.kind },
          ]}
          instance={modelScopeKey(scope)}
          onInstance={() => undefined}
          models={visible.map((m) => ({
            key: modelKey(m),
            name: m.name,
            provider: m.provider ?? undefined,
            searchText: m.id,
            disabled: true,
          }))}
          onModel={() => undefined}
          onClose={() => setPreview(false)}
          finalFocus={previewButton}
        />
      )}
    </div>
  );
}
