import { resolveSnoozeChoices } from "@corral/client/snooze";
import type { SnoozePreset } from "@corral/protocol/config";
import { useMemo } from "react";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  Icon,
  type VisualShortcut,
  type VisualTaskRow,
} from "../../common/ui/index.ts";
import type { VisualTaskActions } from "./shell-types.ts";

function shortcutChord(shortcut: VisualShortcut | undefined): string | undefined {
  return shortcut?.binding == null ? undefined : `${shortcut.prefix} ${shortcut.binding}`;
}

/**
 * One row's menu: copy and rename, then state, then read-only context, then the destructive
 * action. The source item exists only when the task has a source; the branch item only when it has
 * a branch; settle only when the host has a task store.
 */
export function TaskRowMenu({
  row,
  actions,
  onToggleSettle,
  onSnooze,
  onUnsnooze,
  onSnoozeCustom,
  snoozePresets,
  now,
  renameShortcut,
  removeShortcut,
  settleShortcut,
  onCopy,
}: {
  row: VisualTaskRow;
  actions: VisualTaskActions;
  /** Row-originated settle, so the moved row's new home can take the keyboard back. */
  onToggleSettle: ((id: string) => void) | undefined;
  onSnooze: ((id: string, snoozedUntil: number) => void) | undefined;
  onUnsnooze: ((id: string) => void) | undefined;
  onSnoozeCustom: ((id: string) => void) | undefined;
  /** The wake times the menu offers, from the server's config. */
  snoozePresets: readonly SnoozePreset[];
  /** The shell's clock: a duration counts from here, so the choices need no clock of their own. */
  now: number;
  renameShortcut: VisualShortcut | undefined;
  removeShortcut: VisualShortcut | undefined;
  settleShortcut: VisualShortcut | undefined;
  onCopy: (text: string, copied: string) => void;
}) {
  const branch = row.copyBranch;
  const renameChord = shortcutChord(renameShortcut);
  const removeChord = shortcutChord(removeShortcut);
  const settleChord = shortcutChord(settleShortcut);
  // Resolved from the shell's clock, so a duration counts from the time on screen rather than
  // from a Date the menu would read during render.
  const snoozeChoices = useMemo(
    () => (onSnooze === undefined ? [] : resolveSnoozeChoices(snoozePresets, new Date(now))),
    [now, onSnooze, snoozePresets],
  );
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <Icon name="copy" />
          <span>Copy</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuItem
            icon="folder"
            aria-label="Copy workspace path"
            onClick={() => onCopy(row.workspacePath, "Workspace path copied")}
          >
            Path
          </DropdownMenuItem>
          {branch !== undefined && (
            <DropdownMenuItem
              icon="branch"
              aria-label="Copy branch"
              onClick={() => onCopy(branch, "Branch copied")}
            >
              Branch
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            icon="hash"
            aria-label="Copy task ID"
            onClick={() => onCopy(row.id, "Task ID copied")}
          >
            Task ID
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuItem
        icon="task"
        aria-keyshortcuts={renameChord}
        onClick={() => actions.onRename(row.id)}
      >
        Rename task…
        {renameChord !== undefined && (
          <DropdownMenuShortcut aria-hidden="true">{renameChord}</DropdownMenuShortcut>
        )}
      </DropdownMenuItem>
      {onToggleSettle !== undefined && (
        <DropdownMenuItem
          icon={row.settled === true ? "unsettle" : "settle"}
          aria-keyshortcuts={settleChord}
          onClick={() => onToggleSettle(row.id)}
        >
          {row.settled === true ? "Unsettle task" : "Settle task"}
          {settleChord !== undefined && (
            <DropdownMenuShortcut aria-hidden="true">{settleChord}</DropdownMenuShortcut>
          )}
        </DropdownMenuItem>
      )}
      {onSnooze !== undefined &&
        onUnsnooze !== undefined &&
        row.settled !== true &&
        (row.snoozed === true ? (
          <DropdownMenuItem icon="clock" onClick={() => onUnsnooze(row.id)}>
            Wake task
          </DropdownMenuItem>
        ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={row.canSnooze === false}>
              <Icon name="clock" />
              <span>Snooze</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {snoozeChoices.map((choice) => (
                <DropdownMenuItem key={choice.id} onClick={() => onSnooze(row.id, choice.until)}>
                  {`${choice.label} (${choice.when})`}
                </DropdownMenuItem>
              ))}
              {onSnoozeCustom !== undefined && (
                <DropdownMenuItem onClick={() => onSnoozeCustom(row.id)}>Custom…</DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
      <DropdownMenuSeparator />
      {row.hasSource && (
        <DropdownMenuItem icon="source" onClick={() => actions.onViewSource(row.id)}>
          View issue source…
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        variant="destructive"
        icon="remove"
        onClick={() => actions.onRemove(row.id)}
      >
        Remove task…
        {removeChord !== undefined && (
          <DropdownMenuShortcut aria-hidden="true">{removeChord}</DropdownMenuShortcut>
        )}
      </DropdownMenuItem>
    </>
  );
}
