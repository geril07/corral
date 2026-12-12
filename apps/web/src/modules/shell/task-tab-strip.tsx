import type { TerminalInfo } from "@corral/protocol/rpc";
import type { ReactNode } from "react";
import { IconButton, VisualTabStrip, type VisualTabItem } from "../../common/ui/index.ts";
import type { TaskTabGroup } from "./task-tabs.ts";

/** A loose terminal's tab label: its own name, else the program and the folder it runs in. */
export function terminalLabel(terminal: TerminalInfo): string {
  if (terminal.label) return terminal.label;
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
  terminalChatOffered,
  terminalChatShown,
  onToggleTerminalChat,
  canMaximize,
  expanded,
  onToggleGroup,
  onSelect,
  onClose,
}: {
  group: TaskTabGroup;
  position: "top" | "bottom";
  items: VisualTabItem[];
  add: ReactNode;
  terminalChatOffered: boolean;
  terminalChatShown: boolean;
  onToggleTerminalChat: () => void;
  canMaximize: boolean;
  expanded: boolean;
  onToggleGroup: () => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  return (
    <VisualTabStrip
      label={group === "main" ? "Sessions" : "Companion tabs"}
      items={items}
      position={position}
      onSelect={onSelect}
      onClose={onClose}
      dragGroup={group}
      add={add}
      actions={
        terminalChatOffered || canMaximize ? (
          <>
            {terminalChatOffered && (
              <IconButton
                size="chrome"
                label={terminalChatShown ? "Terminal" : "Show terminal as chat"}
                icon={terminalChatShown ? "terminal" : "chat"}
                onClick={onToggleTerminalChat}
              />
            )}
            {canMaximize && (
              <IconButton
                size="chrome"
                label={expanded ? "Restore panel size" : "Maximize panel"}
                icon={expanded ? "minimize" : "maximize"}
                onClick={onToggleGroup}
              />
            )}
          </>
        ) : undefined
      }
    />
  );
}
