import type { TerminalInfo } from "@corral/protocol/rpc";
import type { ReactNode } from "react";
import { IconButton, VisualTabStrip, type VisualTabItem } from "../../common/ui/index.ts";
import type { TaskTabGroup } from "./task-tabs.ts";

/**
 * A terminal's tab label: its own name when renamed, `"shell"` for a task's plain shell, else
 * the program and the folder it runs in (such as an editor opened by `files.openEditor`).
 */
export function terminalLabel(terminal: TerminalInfo): string {
  if (terminal.label) return terminal.label;
  if (terminal.taskId !== null && terminal.args.length === 0) return "shell";
  const program = terminal.command.split("/").pop() || terminal.command;
  const folder = terminal.cwd.replace(/\/+$/, "").split("/").pop() || "/";
  return `${program} · ${folder}`;
}

/** One group's tab strip and its pane controls. */
export function TaskTabStrip({
  group,
  position,
  items,
  add,
  canMaximize,
  expanded,
  onToggleGroup,
  onSelect,
  onClose,
  onPin,
}: {
  group: TaskTabGroup;
  position: "top" | "bottom";
  items: VisualTabItem[];
  add: ReactNode;
  canMaximize: boolean;
  expanded: boolean;
  onToggleGroup: () => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onPin?: ((id: string) => void) | undefined;
}) {
  return (
    <VisualTabStrip
      label={group === "main" ? "Sessions" : "Companion tabs"}
      items={items}
      position={position}
      onSelect={onSelect}
      onClose={onClose}
      onPin={onPin}
      dragGroup={group}
      add={add}
      actions={
        canMaximize ? (
          <IconButton
            size="chrome"
            label={expanded ? "Restore panel size" : "Maximize panel"}
            icon={expanded ? "minimize" : "maximize"}
            onClick={onToggleGroup}
          />
        ) : undefined
      }
    />
  );
}
