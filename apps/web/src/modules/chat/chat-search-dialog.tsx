import type { ChatSearchResult } from "@corral/protocol/rpc";
import { useEffect, useState } from "react";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  TaskCommandDialog,
  useTaskDialogClose,
} from "../../common/ui/index.ts";

/** How long typing settles before the server is asked; local SQLite is fast, the debounce is not. */
const SEARCH_DEBOUNCE_MS = 120;

/**
 * Full-text search over the chat transcripts. Choosing a row hands the hit back to the shell,
 * which selects its task, opens that session and asks the chat view to reveal the item.
 */
export function ChatSearchDialog({
  search,
  taskTitle,
  onSelect,
  onClose,
}: {
  search: (query: string) => Promise<ChatSearchResult[]>;
  taskTitle: (taskId: string) => string | undefined;
  onSelect: (hit: ChatSearchResult) => void;
  onClose: () => void;
}) {
  return (
    <TaskCommandDialog title="Search chats" onClose={onClose}>
      <SearchBody search={search} taskTitle={taskTitle} onSelect={onSelect} />
    </TaskCommandDialog>
  );
}

function SearchBody({
  search,
  taskTitle,
  onSelect,
}: {
  search: (query: string) => Promise<ChatSearchResult[]>;
  taskTitle: (taskId: string) => string | undefined;
  onSelect: (hit: ChatSearchResult) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<readonly ChatSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const close = useTaskDialogClose();
  const trimmed = query.trim();
  const shown = trimmed === "" ? [] : results;

  useEffect(() => {
    if (trimmed === "") return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      void search(trimmed)
        .then((hits) => {
          if (!cancelled) setResults(hits);
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, trimmed]);

  return (
    <Command label="Search chats" shouldFilter={false}>
      <CommandInput
        aria-label="Search chats"
        placeholder="Search chats…"
        value={query}
        onValueChange={(value) => {
          setQuery(value);
          if (value.trim() === "") {
            setResults([]);
            setSearching(false);
          } else {
            setSearching(true);
          }
        }}
        autoFocus
      />
      <CommandList>
        {shown.map((hit) => (
          <CommandItem
            key={`${hit.taskId}:${hit.sessionId}:${hit.itemId}`}
            value={`${hit.taskId}:${hit.sessionId}:${hit.itemId}`}
            onSelect={() => {
              onSelect(hit);
              close?.();
            }}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-xs text-muted-foreground">
                {taskTitle(hit.taskId) ?? "Task"}
              </span>
              <span data-search-snippet="" className="truncate">
                {hit.snippet}
              </span>
            </span>
          </CommandItem>
        ))}
        {trimmed !== "" && !searching && shown.length === 0 && (
          <CommandEmpty>No message matches.</CommandEmpty>
        )}
      </CommandList>
    </Command>
  );
}
