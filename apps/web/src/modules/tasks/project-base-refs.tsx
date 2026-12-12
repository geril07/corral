import type { ProjectBaseRefs } from "@corral/protocol/rpc";
import { describeError } from "@corral/client/rpc-errors";
import { useRpcQuery } from "../../common/hooks/use-rpc-query.ts";
import {
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxSearch,
  Icon,
} from "../../common/ui/index.ts";

/**
 * One read per project for both the branch picker and the checkout fact. The project is the only
 * key, so a change of project cannot mix two repositories' lists.
 */
export function useProjectBaseRefs(
  loadBaseRefs: (projectId: string, signal: AbortSignal) => Promise<ProjectBaseRefs>,
  projectId: string | undefined,
) {
  const query = useRpcQuery((signal) => loadBaseRefs(projectId!, signal), projectId, {
    enabled: projectId !== undefined,
  });
  return {
    status: query.status,
    data: query.data,
    error: query.status === "error" ? describeError(query.error) : undefined,
  };
}

export function BranchControl({
  names,
  remote,
  status,
  error,
  value,
  onChange,
  onOpenChange,
}: {
  names: readonly string[];
  remote: ReadonlySet<string>;
  status: ReturnType<typeof useProjectBaseRefs>["status"];
  error: string | undefined;
  value: string;
  onChange: (branch: string) => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Combobox
      items={names}
      value={value}
      onOpenChange={onOpenChange}
      onValueChange={(next) => {
        if (next === null) return;
        onChange(next);
      }}
      autoHighlight
    >
      <ComboboxButton layout="text" aria-label={`Base branch ${value}`}>
        <Icon name="branch" size="row" />
        <span className="min-w-0 truncate">from {value}</span>
      </ComboboxButton>
      <ComboboxContent align="start">
        <ComboboxSearch
          variant="band"
          aria-label="Search branches"
          placeholder="Search branches"
          autoFocus
        />
        {status === "error" ? (
          <p
            className="m-0 py-chrome-row px-chrome-panel text-status-error text-chrome leading-chrome-line"
            role="alert"
          >
            {error}
          </p>
        ) : (
          <ComboboxEmpty>No results found</ComboboxEmpty>
        )}
        <ComboboxList scrollbar="visible">
          {(name: string) => (
            <ComboboxItem key={name} value={name}>
              <span className="min-w-0 flex-1 truncate">{name}</span>
              {remote.has(name) && (
                <span className="flex-none text-faint text-chrome-caption leading-chrome-line">
                  remote
                </span>
              )}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
