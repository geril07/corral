import type { CorralClient } from "@corral/client/corral-client";
import { describeError } from "@corral/client/rpc-errors";
import type { FileSearchEntry } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  FILE_AUTOCOMPLETE_DEBOUNCE_MS,
  FILE_SEARCH_FEATURE,
} from "../../common/composer-autocomplete.tsx";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import { formatModShortcut, isMacPlatform } from "../../common/lib/link-activation.ts";
import {
  Command,
  CommandEmpty,
  CommandFooter,
  CommandInput,
  CommandItem,
  CommandList,
  FileTypeIcon,
  Spinner,
  TaskCommandDialog,
} from "../../common/ui/index.ts";
import type { OpenFileTarget } from "../files/index.ts";
import { matchHighlightSpans } from "./quick-open-match.ts";

const FILE_SEARCH_LIMIT = 50;
const SPINNER_DELAY_MS = 150;

type OpenMode = "default" | "alternate";

export function QuickOpenDialog({
  client,
  taskId,
  workspaceRevision,
  onOpenFile,
  onClose,
}: {
  client: CorralClient;
  taskId: string;
  workspaceRevision: number;
  onOpenFile: (path: string, options?: OpenFileTarget) => void;
  onClose: () => void;
}) {
  // Captured before Base UI moves focus into the dialog, so Escape restores the pane that had it.
  const opener = useRef<HTMLElement | null>(
    typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
      ? document.activeElement
      : null,
  );
  const opened = useRef(false);
  const queued = useRef<OpenMode | null>(null);
  const features = useServerFeatures(client);
  const featuresReady = features !== undefined;
  const canSearch = features?.includes(FILE_SEARCH_FEATURE) === true;
  const scope = useMemo(() => ({ taskId, workspaceRevision }), [taskId, workspaceRevision]);
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<readonly FileSearchEntry[]>([]);
  const [selected, setSelected] = useState("");
  const [fetching, setFetching] = useState(true);
  const [showSpinner, setShowSpinner] = useState(false);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  const entriesRef = useRef<readonly FileSearchEntry[]>([]);
  const selectedRef = useRef<string | undefined>(undefined);
  const loadingRef = useRef(true);
  const generation = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // A command palette that invoked Go to file restores its own opener after closing; taking focus
  // on the next frame keeps the search input active once that handoff has settled.
  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const openEntry = useCallback(
    (entry: FileSearchEntry, mode: OpenMode) => {
      queued.current = null;
      opened.current = true;
      onOpenFile(entry.path, mode === "alternate" ? { alternate: true } : {});
      onClose();
    },
    [onClose, onOpenFile, opened, queued],
  );
  const openEntryRef = useRef(openEntry);
  useEffect(() => {
    openEntryRef.current = openEntry;
  }, [openEntry]);

  useEffect(() => {
    if (!fetching) return undefined;
    const timer = window.setTimeout(() => setShowSpinner(true), SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [fetching, query]);

  useEffect(() => {
    const gen = ++generation.current;
    let cancelled = false;
    let controller: AbortController | undefined;
    if (!featuresReady) return undefined;
    if (!canSearch) {
      entriesRef.current = [];
      selectedRef.current = undefined;
      loadingRef.current = false;
      // oxlint-disable-next-line react/set-state-in-effect -- the capability answer settles the empty state.
      setFetching(false);
      setShowSpinner(false);
      setEntries([]);
      setSelected("");
      setSearchError(undefined);
      return undefined;
    }
    loadingRef.current = true;
    setFetching(true);
    const delay = query.trim() === "" ? 0 : FILE_AUTOCOMPLETE_DEBOUNCE_MS;
    const timer = window.setTimeout(() => {
      controller = new AbortController();
      setSearchError(undefined);
      void client.connection.api.files
        .search(
          { scope, query: query.trim(), limit: FILE_SEARCH_LIMIT },
          { signal: controller.signal },
        )
        .then(
          (result) => {
            if (cancelled || gen !== generation.current) return;
            const files = result.entries.filter((entry) => entry.kind === "file");
            const previous = selectedRef.current;
            const nextSelected =
              previous !== undefined && files.some((entry) => entry.path === previous)
                ? previous
                : files[0]?.path;
            entriesRef.current = files;
            selectedRef.current = nextSelected;
            setEntries(files);
            setSelected(nextSelected ?? "");
            setSearchError(undefined);
            loadingRef.current = false;
            setFetching(false);
            setShowSpinner(false);
            const pending = queued.current;
            queued.current = null;
            if (pending !== null) {
              const chosen = files.find((entry) => entry.path === nextSelected) ?? files[0];
              if (chosen !== undefined) openEntryRef.current(chosen, pending);
            }
          },
          (error: unknown) => {
            if (cancelled || gen !== generation.current || controller?.signal.aborted === true) {
              return;
            }
            entriesRef.current = [];
            selectedRef.current = undefined;
            setEntries([]);
            setSelected("");
            setSearchError(describeError(error));
            loadingRef.current = false;
            setFetching(false);
            setShowSpinner(false);
            queued.current = null;
          },
        );
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller?.abort();
    };
  }, [canSearch, client, featuresReady, query, queued, scope]);

  const changeQuery = (next: string) => {
    generation.current += 1;
    loadingRef.current = true;
    entriesRef.current = [];
    selectedRef.current = undefined;
    queued.current = null;
    setQuery(next);
    setEntries([]);
    setSelected("");
    setFetching(true);
    setShowSpinner(false);
    setSearchError(undefined);
  };

  const chooseSelected = (mode: OpenMode) => {
    if (loadingRef.current) {
      queued.current = mode;
      return;
    }
    const list = entriesRef.current;
    if (list.length === 0) return;
    const chosen = list.find((entry) => entry.path === selectedRef.current) ?? list[0];
    if (chosen !== undefined) openEntry(chosen, mode);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    const mod = isMacPlatform() ? event.metaKey : event.ctrlKey;
    chooseSelected(mod ? "alternate" : "default");
  };

  return (
    <TaskCommandDialog
      title="Go to file"
      finalFocus={() => (opened.current ? false : (opener.current ?? true))}
      onRequestClose={() => {
        queued.current = null;
      }}
      onClose={onClose}
    >
      <Command
        label="Search files"
        loop
        shouldFilter={false}
        value={selected}
        onValueChange={(value) => {
          selectedRef.current = value;
          setSelected(value);
        }}
      >
        <CommandInput
          inputRef={inputRef}
          aria-label="Search files"
          placeholder="Search files…"
          autoFocus
          value={query}
          onValueChange={changeQuery}
          onKeyDown={onKeyDown}
          trailing={showSpinner ? <Spinner /> : undefined}
        />
        <CommandList variant="fixed">
          {entries.map((entry) => (
            <CommandItem
              key={entry.path}
              value={entry.path}
              aria-label={entry.path}
              onSelect={() => openEntry(entry, "default")}
            >
              <FileRow entry={entry} query={query} />
            </CommandItem>
          ))}
          {!fetching && entries.length === 0 && (
            <CommandEmpty>
              {searchError === undefined ? (
                "No matching files."
              ) : (
                <span role="alert">{searchError}</span>
              )}
            </CommandEmpty>
          )}
        </CommandList>
        <CommandFooter>
          ↑↓ Navigate · Enter Open · {formatModShortcut("Enter")} Open to side · Esc Close
        </CommandFooter>
      </Command>
    </TaskCommandDialog>
  );
}

function FileRow({ entry, query }: { entry: FileSearchEntry; query: string }) {
  const slash = entry.path.lastIndexOf("/");
  const directory = slash > 0 ? entry.path.slice(0, slash) : undefined;
  return (
    <>
      <FileTypeIcon path={entry.path} />
      <span className="visual-palette-title">{highlightMatch(entry.name, query)}</span>
      {directory !== undefined && (
        <span className="visual-palette-branch">
          <span className="visual-palette-branch-name">{directory}</span>
        </span>
      )}
    </>
  );
}

function highlightMatch(text: string, query: string): ReactNode {
  const spans = matchHighlightSpans(text, query);
  if (spans.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) parts.push(text.slice(cursor, span.start));
    parts.push(
      <mark key={span.start} className="visual-palette-match" data-palette-match="">
        {text.slice(span.start, span.end)}
      </mark>,
    );
    cursor = span.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}
