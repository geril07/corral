import type { ChatSearchResult } from "@corral/protocol/rpc";
import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import {
  Button,
  PickerAutocomplete,
  TaskDialog,
  VisualTaskStatus,
  type VisualTaskRow,
} from "../../common/ui/index.ts";
import {
  hasMessageWords,
  messageSearchResults,
  taskSearchResults,
  type SearchResult,
} from "./search-results.ts";

/** How long typing settles before the server is asked; local SQLite is fast, the debounce is not. */
const SEARCH_DEBOUNCE_MS = 120;
const NO_HITS: readonly ChatSearchResult[] = [];

export interface SearchDialogProps {
  /** The sidebar's rows, active first; the local finder searches everything the client watches. */
  rows: readonly VisualTaskRow[];
  /** Full-text search over chat transcripts. The dialog debounces it and only asks for a real query. */
  searchMessages: (query: string) => Promise<ChatSearchResult[]>;
  onOpen: (id: string) => void;
  onReveal: (hit: ChatSearchResult, query: string) => void;
  /** The opener when the search is cancelled; choosing a row lets its pane take the keyboard. */
  finalFocus?: ComponentProps<typeof TaskDialog>["finalFocus"];
  onClose: () => void;
}

/**
 * The sidebar's one search: ranked task matches over the watched rows, then the server's message
 * snippets below them in the same keyboard list. Local facts answer while typing; the content
 * index is asked only once the query settles, and an answer from an older query is ignored so a
 * late reply cannot replace results or redirect Enter.
 */
export function SearchDialog({
  rows,
  searchMessages,
  onOpen,
  onReveal,
  finalFocus,
  onClose,
}: SearchDialogProps) {
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<readonly ChatSearchResult[]>(NO_HITS);
  const [searching, setSearching] = useState(false);
  // Written in the input handler, before React commits, so a reply that lands between an edit and
  // its effect still sees the query it belongs to.
  const currentQuery = useRef("");
  const tasks = useMemo(() => taskSearchResults(query, rows), [query, rows]);
  const messages = useMemo(() => messageSearchResults(hits, rows), [hits, rows]);
  const results = useMemo(() => [...tasks, ...messages], [tasks, messages]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!hasMessageWords(trimmed)) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      void Promise.resolve()
        .then(() => searchMessages(trimmed))
        .then((next) => {
          if (!cancelled && currentQuery.current === trimmed) setHits(next);
        })
        .catch(() => {
          if (!cancelled && currentQuery.current === trimmed) setFailed(true);
        })
        .finally(() => {
          if (!cancelled && currentQuery.current === trimmed) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, searchMessages, attempt]);

  const changeQuery = (next: string) => {
    const trimmed = next.trim();
    currentQuery.current = trimmed;
    setFailed(false);
    setQuery(next);
    // Results for the previous query are never a valid destination for this one.
    setHits(NO_HITS);
    setSearching(hasMessageWords(trimmed));
  };

  const choose = (result: SearchResult) => {
    if (result.kind === "task") {
      onOpen(result.row.id);
    } else {
      if (!rows.some((row) => row.id === result.hit.taskId)) return;
      onReveal(result.hit, query.trim());
    }
    onClose();
  };

  const empty = results.length === 0 && !failed && !searching ? "No results found" : undefined;

  return (
    <TaskDialog
      title="Search tasks and messages"
      layout="path-picker"
      showCloseButton={false}
      finalFocus={finalFocus}
      onClose={onClose}
    >
      <PickerAutocomplete
        label="Results"
        inputLabel="Search tasks and messages"
        placeholder="Search tasks and messages…"
        autoHighlight="always"
        items={results}
        query={query}
        onQueryChange={changeQuery}
        filter={null}
        itemKey={(result) => result.key}
        itemToStringValue={resultToString}
        itemLabel={resultLabel}
        renderItem={(result) =>
          result.kind === "task" ? <TaskRow row={result.row} /> : <MessageRow result={result} />
        }
        onChoose={choose}
        onClose={onClose}
        empty={empty}
      />
      {failed && (
        <div role="alert">
          Message search failed.{" "}
          <Button
            variant="outline"
            onClick={() => {
              setFailed(false);
              setSearching(true);
              retry((value) => value + 1);
            }}
          >
            Retry
          </Button>
        </div>
      )}
    </TaskDialog>
  );
}

function TaskRow({ row }: { row: VisualTaskRow }) {
  const context = [row.project, row.copyBranch, row.settled === true ? "settled" : undefined]
    .filter((part) => part !== undefined)
    .join(" · ");
  return (
    <>
      <span className="visual-project-avatar" aria-hidden="true">
        {row.projectInitial}
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="truncate">{row.title}</span>
        <span className="truncate text-xs text-muted-foreground">{context}</span>
      </span>
      {row.status !== undefined && <VisualTaskStatus status={row.status} showTime={false} />}
      {row.activityAge !== undefined && (
        <span
          className="min-w-10 shrink-0 text-right text-xs text-muted-foreground tabular-nums"
          title={
            row.activityAt === undefined ? undefined : new Date(row.activityAt).toLocaleString()
          }
        >
          {row.activityAge}
        </span>
      )}
    </>
  );
}

function MessageRow({ result }: { result: Extract<SearchResult, { kind: "message" }> }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col text-left">
      <span className="truncate text-xs text-muted-foreground">{result.taskTitle ?? "Task"}</span>
      <span data-search-snippet="" className="truncate">
        {result.hit.snippet}
      </span>
    </span>
  );
}

/** The row's accessible name spells out the facts the visual row shows compactly. */
function resultLabel(result: SearchResult): string {
  return result.kind === "task"
    ? [
        result.row.title,
        result.row.copyBranch === undefined ? undefined : `branch ${result.row.copyBranch}`,
        result.row.project,
        result.row.settled === true ? "settled" : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(" — ")
    : `${result.taskTitle ?? "Task"} — ${result.hit.snippet}`;
}

function resultToString(result: SearchResult): string {
  return result.kind === "task" ? result.row.title : result.hit.snippet;
}
