import type { CorralClient } from "@corral/client/corral-client";
import { describeError } from "@corral/client/rpc-errors";
import type {
  AgentAvailability,
  AgentSettings,
  ClientConfig,
  LaunchProfile,
} from "@corral/protocol/config";
import type {
  AgentKind,
  ImportCandidate,
  ImportSource,
  Project,
  SessionId,
} from "@corral/protocol/rpc";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import "./import-session-dialog.css";
import {
  AgentIcon,
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  Hint,
  Input,
  Kbd,
  TaskDialog,
} from "../../common/ui/index.ts";
import {
  defaultLaunch,
  launchKey,
  launchName,
  launchOptions,
  type LaunchSelection,
} from "../sessions/index.ts";

const PAGE_SIZE = 50;

function agentLabel(kind: AgentKind): string {
  return kind === "acp" ? "ACP" : kind.charAt(0).toUpperCase() + kind.slice(1);
}

function sourceOf(selection: LaunchSelection): ImportSource {
  if (selection.acpAgent) return { kind: "acp", acpAgentId: selection.acpAgent.id };
  const kind = selection.kind;
  if (kind === "acp") throw new Error("an ACP source names its configured entry");
  return selection.profile ? { kind, profileId: selection.profile.id } : { kind };
}

function ageLabel(at: number | null): string {
  if (at === null) return "unknown age";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  const days = Math.round(hours / 24);
  return `${days} d`;
}

function availabilityLabel(candidate: ImportCandidate): string {
  switch (candidate.availability.status) {
    case "available":
      return candidate.view === "terminal" ? "Terminal" : "Import";
    case "existing":
      return "Open task";
    case "worktree-in-use":
      return "Worktree in use";
    case "busy":
      return "Busy";
  }
  return "Import";
}

export interface ImportSessionDialogProps {
  client: CorralClient;
  projects: readonly Project[];
  projectId: string | null;
  config: ClientConfig;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  agentAvailability: readonly AgentAvailability[];
  chatDrivers: readonly AgentKind[];
  onAddProject: () => void;
  onOpenTask: (id: string) => void;
  onImported: (taskId: string, sessionId: SessionId) => void;
  onClose: () => void;
  /** The live control that opened the dialog; focus returns there on cancel. */
  opener: HTMLElement | null;
}

/**
 * The Import session picker: a source rail and a metadata-only result list for exactly one
 * source. Selecting a source never imports; Enter or a click imports an eligible row, opens an
 * already-represented one, and reports an occupied worktree without creating anything.
 */
export function ImportSessionDialog({
  client,
  projects,
  projectId,
  config,
  profiles,
  agents,
  agentAvailability,
  chatDrivers,
  onAddProject,
  onOpenTask,
  onImported,
  onClose,
  opener,
}: ImportSessionDialogProps) {
  const [chosenProject, setChosenProject] = useState(projectId ?? projects[0]?.id ?? null);
  const project = projects.find((candidate) => candidate.id === chosenProject);
  const options = useMemo(
    () => launchOptions(profiles, agents, config.acpAgents),
    [profiles, agents, config.acpAgents],
  );
  const preferred = useMemo(
    () =>
      project === undefined
        ? options[0]
        : (defaultLaunch(config.projects[project.path] ?? config.tasks, profiles, agents) ??
          options[0]),
    [project, options, profiles, agents, config],
  );
  // Until the user picks a source, the current project's configured default follows every project
  // change; an explicit pick survives later project changes.
  const [explicitSourceKey, setExplicitSourceKey] = useState<string | null>(null);
  const explicit =
    explicitSourceKey === null
      ? undefined
      : options.find((option) => launchKey(option) === explicitSourceKey);
  const source = explicit ?? preferred ?? options[0];
  const sourceKey = source === undefined ? "" : launchKey(source);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [highlight, setHighlight] = useState(0);
  const [importing, setImporting] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [pageOwner, setPageOwner] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const token = useRef(0);
  const mounted = useRef(true);
  const success = useRef(false);
  const lastIdentity = useRef("");
  const id = useId();
  useEffect(
    () => () => {
      mounted.current = false;
      token.current += 1;
    },
    [],
  );

  const availability =
    source === undefined
      ? undefined
      : agentAvailability.find(
          (entry) =>
            entry.kind === source.kind &&
            (source.acpAgent === null || source.acpAgent === undefined
              ? entry.acpAgentId === undefined
              : entry.acpAgentId === source.acpAgent.id),
        );
  const chatSupported =
    source !== undefined && (source.kind === "codex" || chatDrivers.includes(source.kind));
  const sourceProblem =
    source === undefined
      ? "No importable agent is enabled."
      : availability?.found === false
        ? `${launchName(source)} is not installed on the server.`
        : !chatSupported
          ? `${launchName(source)} has no structured chat driver in this build.`
          : undefined;

  useEffect(() => {
    const identity = `${project?.id ?? ""}|${source === undefined ? "" : launchKey(source)}|${query}|${sourceProblem ?? ""}`;
    token.current += 1;
    if (lastIdentity.current !== identity) {
      lastIdentity.current = identity;
      setCandidates([]);
      setCursor(null);
      setTruncated(false);
      setHighlight(0);
      setRowErrors(new Map());
      setLoadingMore(false);
      setPageOwner("");
    }
    if (project === undefined || source === undefined) {
      // oxlint-disable-next-line react/set-state-in-effect -- a missing source has no request
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    if (sourceProblem !== undefined) {
      setLoading(false);
      setError(undefined);
      return undefined;
    }
    const current = token.current;
    setLoading(true);
    setError(undefined);
    const timer = setTimeout(() => {
      void client.connection.api.sessions
        .importCandidates({
          projectId: project.id,
          source: sourceOf(source),
          ...(query.trim() === "" ? {} : { query: query.trim() }),
          limit: PAGE_SIZE,
        })
        .then((page) => {
          if (token.current !== current) return;
          setCandidates(page.candidates);
          setCursor(page.nextCursor);
          setTruncated(page.truncated);
          setPageOwner(`${project.id}|${launchKey(source)}`);
          setHighlight(0);
          setLoading(false);
        })
        .catch((failure: unknown) => {
          if (token.current !== current) return;
          setCandidates([]);
          setCursor(null);
          setTruncated(false);
          setError(describeError(failure));
          setLoading(false);
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [client, project, source, query, sourceProblem, reloadKey]);

  const loadOlder = () => {
    if (project === undefined || source === undefined || cursor === null || loadingMore) return;
    const current = token.current;
    setLoadingMore(true);
    void client.connection.api.sessions
      .importCandidates({
        projectId: project.id,
        source: sourceOf(source),
        ...(query.trim() === "" ? {} : { query: query.trim() }),
        cursor,
        limit: PAGE_SIZE,
      })
      .then((page) => {
        if (token.current !== current) return;
        setCandidates((all) => [...all, ...page.candidates]);
        setCursor(page.nextCursor);
        setTruncated(page.truncated);
      })
      .catch((failure: unknown) => {
        if (token.current !== current) return;
        setError(describeError(failure));
      })
      .finally(() => {
        if (mounted.current) setLoadingMore(false);
      });
  };

  const choose = (candidate: ImportCandidate) => {
    if (
      project === undefined ||
      source === undefined ||
      loading ||
      sourceProblem !== undefined ||
      pageOwner !== `${project.id}|${launchKey(source)}`
    )
      return;
    if (candidate.availability.status === "existing") {
      onOpenTask(candidate.availability.taskId);
      onClose();
      return;
    }
    if (candidate.availability.status === "worktree-in-use") {
      onOpenTask(candidate.availability.taskId);
      onClose();
      return;
    }
    if (candidate.availability.status !== "available" || importing !== null) return;
    setImporting(candidate.candidateKey);
    setRowErrors((errors) => without(errors, candidate.agentSessionId));
    void client.connection.api.tasks
      .importSession({
        projectId: project.id,
        source: sourceOf(source),
        candidateKey: candidate.candidateKey,
      })
      .then((result) => {
        if (!mounted.current) return;
        setImporting(null);
        success.current = true;
        onImported(result.task.id, result.session.id);
        onClose();
      })
      .catch((failure: unknown) => {
        if (!mounted.current) return;
        setImporting(null);
        setRowErrors((errors) => {
          const next = new Map(errors);
          next.set(candidate.agentSessionId, describeError(failure));
          return next;
        });
        // A candidate that vanished or changed while the dialog was open is re-read; a live one
        // keeps its row error so the sentence stays beside the choice.
        setReloadKey((key) => key + 1);
      });
  };

  const move = (delta: number) => {
    if (candidates.length === 0) return;
    setHighlight((index) => (index + delta + candidates.length) % candidates.length);
  };

  const startImportOrOpen = () => {
    if (loading || importing !== null) return;
    const candidate = candidates[highlight];
    if (candidate !== undefined) choose(candidate);
  };

  return (
    <TaskDialog
      title="Import session"
      description="Continue an existing agent conversation in this project."
      layout="picker"
      showCloseButton={false}
      initialFocus={search}
      finalFocus={() => (success.current ? false : opener)}
      onClose={onClose}
    >
      <div className="visual-import-dialog">
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <span className="text-sm font-medium">Import session</span>
          <div className="ml-auto flex items-center gap-2">
            {projects.length === 0 ? (
              <Button size="sm" variant="outline" onClick={onAddProject}>
                Add project
              </Button>
            ) : (
              <Combobox
                items={projects.map((entry) => entry.id)}
                value={chosenProject}
                onValueChange={(value) => {
                  if (typeof value === "string") setChosenProject(value);
                }}
              >
                <ComboboxButton layout="bounded" size="sm" aria-label="Import project">
                  {project?.name ?? "Choose project"}
                </ComboboxButton>
                <ComboboxContent align="end" layout="anchor" skin="visual">
                  <ComboboxList>
                    {projects.map((entry) => (
                      <ComboboxItem key={entry.id} value={entry.id}>
                        {entry.name}
                      </ComboboxItem>
                    ))}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            )}
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          <div
            ref={rail}
            role="radiogroup"
            aria-label="Import agent and profile"
            className="model-picker-rail flex w-14 shrink-0 flex-col items-center gap-1 border-r py-2"
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || (event.key === "Tab" && !event.shiftKey)) {
                event.preventDefault();
                search.current?.focus();
              } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const index = options.findIndex((option) => launchKey(option) === sourceKey);
                const step = event.key === "ArrowDown" ? 1 : -1;
                const nextIndex = (index + step + options.length) % options.length;
                const next = options[nextIndex];
                if (next === undefined) return;
                setExplicitSourceKey(launchKey(next));
                requestAnimationFrame(() =>
                  document.getElementById(`${id}-source-${nextIndex}`)?.focus(),
                );
              }
            }}
          >
            {options.map((option, index) => {
              const key = launchKey(option);
              const label = launchName(option);
              const badge = option.profile
                ? option.profile.name
                    .replace(/[^A-Za-z0-9]/gu, "")
                    .slice(0, 2)
                    .toUpperCase()
                : option.acpAgent
                  ? "ACP"
                  : undefined;
              return (
                <Hint key={key} content={`${agentLabel(option.kind)} · ${label}`} side="right">
                  <Button
                    type="button"
                    id={`${id}-source-${index}`}
                    variant="ghost"
                    size="icon"
                    layout="rail"
                    role="radio"
                    aria-checked={key === sourceKey}
                    aria-label={`${agentLabel(option.kind)} · ${label}`}
                    tabIndex={key === sourceKey ? 0 : -1}
                    onClick={() => setExplicitSourceKey(key)}
                  >
                    <AgentIcon kind={option.kind} size="chrome" />
                    {badge !== undefined && badge !== "" && (
                      <span aria-hidden="true" className="model-picker-badge">
                        {badge}
                      </span>
                    )}
                  </Button>
                </Hint>
              );
            })}
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="border-b px-4 py-3">
              <div className="text-sm font-medium">
                {source === undefined
                  ? "No source"
                  : `${agentLabel(source.kind)}${source.profile ? ` · ${source.profile.name}` : source.acpAgent ? ` · ${source.acpAgent.label}` : ""}`}
                {source?.kind === "codex" && (
                  <span className="ml-2 text-xs font-normal text-muted-foreground">Terminal</span>
                )}
              </div>
              <div className="mt-2">
                <Input
                  ref={search}
                  type="search"
                  aria-label="Search conversations"
                  placeholder="Search title, branch, path or session ID"
                  value={query}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      move(1);
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      move(-1);
                    } else if (event.key === "Enter") {
                      event.preventDefault();
                      startImportOrOpen();
                    } else if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      rail.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
                    }
                  }}
                />
              </div>
            </div>

            <div
              className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
              role="listbox"
              aria-label="Conversations"
            >
              <Message
                loading={loading}
                error={error}
                empty={
                  sourceProblem ??
                  (query.trim() !== ""
                    ? "No matches in this page. Older conversations may still match; load older results."
                    : "No conversations found in this source.")
                }
                hasRows={candidates.length > 0}
                onRetry={() => setReloadKey((key) => key + 1)}
              />
              {candidates.map((candidate, index) => {
                const state = candidate.availability.status;
                const actionable =
                  state === "available" || state === "existing" || state === "worktree-in-use";
                const rowError = rowErrors.get(candidate.agentSessionId);
                const action =
                  importing === candidate.candidateKey
                    ? "Importing…"
                    : availabilityLabel(candidate);
                return (
                  <Button
                    key={candidate.agentSessionId}
                    type="button"
                    variant="ghost"
                    size="row"
                    layout="result"
                    role="option"
                    id={`${id}-option-${index}`}
                    tabIndex={index === highlight ? 0 : -1}
                    aria-selected={index === highlight}
                    aria-disabled={!actionable || undefined}
                    aria-label={`${candidate.title}, ${action}`}
                    data-import-row=""
                    title={`${candidate.title}\n${candidate.launchCwd}\n${candidate.agentSessionId}`}
                    onMouseEnter={() => setHighlight(index)}
                    onFocus={() => setHighlight(index)}
                    onKeyDown={(event) => {
                      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                        event.preventDefault();
                        const step = event.key === "ArrowDown" ? 1 : -1;
                        const next = (index + step + candidates.length) % candidates.length;
                        setHighlight(next);
                        document.getElementById(`${id}-option-${next}`)?.focus();
                      } else if (event.key === "Enter") {
                        event.preventDefault();
                        choose(candidate);
                      } else if (event.key === "ArrowLeft") {
                        event.preventDefault();
                        rail.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
                      }
                    }}
                    onClick={() => choose(candidate)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{candidate.title}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {candidate.workspacePath === project?.path ? "main checkout" : "worktree"}
                        {" · "}
                        {candidate.branch ?? "detached"}
                        {candidate.launchCwd !== candidate.workspacePath
                          ? ` · ${candidate.launchCwd.slice(candidate.workspacePath.length + 1)}`
                          : ""}
                      </span>
                      {rowError !== undefined && (
                        <span role="alert" className="block text-xs text-destructive">
                          {rowError}
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 text-right text-xs text-muted-foreground">
                      <span className="block">{ageLabel(candidate.updatedAt)}</span>
                      <span className="block">{action}</span>
                    </span>
                  </Button>
                );
              })}
              {cursor !== null && candidates.length > 0 && (
                <div className="px-3 py-2">
                  <Button size="sm" variant="outline" disabled={loadingMore} onClick={loadOlder}>
                    {loadingMore ? "Loading…" : "Load older"}
                  </Button>
                </div>
              )}
              {truncated && (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  This source has more conversations than were listed. Older results may be missing.
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
              <span>
                Continuing writes to the original conversation. Close the external CLI using it
                first.
              </span>
              <span className="hidden shrink-0 items-center gap-2 sm:flex">
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd>
                <span>Select</span>
                <Kbd>Enter</Kbd>
                <span>Import</span>
                <Kbd>Esc</Kbd>
                <span>Back</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </TaskDialog>
  );
}

function Message({
  loading,
  error,
  empty,
  hasRows,
  onRetry,
}: {
  loading: boolean;
  error: string | undefined;
  empty: string;
  hasRows: boolean;
  onRetry: () => void;
}) {
  if (loading) return <p className="px-3 py-4 text-sm text-muted-foreground">Loading…</p>;
  if (error !== undefined)
    return (
      <div className="flex flex-col items-start gap-2 px-3 py-4 text-sm" role="alert">
        <span>{error}</span>
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  if (!hasRows) return <p className="px-3 py-4 text-sm text-muted-foreground">{empty}</p>;
  return null;
}

function without(errors: ReadonlyMap<string, string>, key: string): ReadonlyMap<string, string> {
  if (!errors.has(key)) return errors;
  const next = new Map(errors);
  next.delete(key);
  return next;
}
