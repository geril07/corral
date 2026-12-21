import { useRef, useState, type KeyboardEvent } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  IconButton,
  type VisualShortcut,
} from "../../common/ui/index.ts";

function chordOf(shortcut: VisualShortcut | undefined): string | undefined {
  return shortcut?.binding == null ? undefined : `${shortcut.prefix} ${shortcut.binding}`;
}

/**
 * One group's add control: a plain click starts a terminal there, while its context menu stays
 * anchored to the button and opens a tab of any kind in the same group.
 */
export function TaskTabAdd({
  position,
  newTerminalShortcut,
  openFilesShortcut,
  openChangesShortcut,
  findFileShortcut,
  onNewTerminal,
  onOpenFiles,
  onOpenChanges,
  onFindFile,
}: {
  position: "top" | "bottom";
  newTerminalShortcut: VisualShortcut | undefined;
  openFilesShortcut: VisualShortcut | undefined;
  openChangesShortcut: VisualShortcut | undefined;
  findFileShortcut: VisualShortcut | undefined;
  onNewTerminal: () => void;
  onOpenFiles: () => void;
  onOpenChanges: () => void;
  onFindFile: () => void;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // A selected item hands the keyboard to the surface it opened; only a dismissal returns to `+`.
  const activatedItem = useRef(false);
  const openMenu = () => {
    activatedItem.current = false;
    setOpen(true);
  };
  const choose = (action: () => void) => () => {
    activatedItem.current = true;
    action();
  };
  const newTerminalChord = chordOf(newTerminalShortcut);
  const openFilesChord = chordOf(openFilesShortcut);
  const openChangesChord = chordOf(openChangesShortcut);
  const findFileChord = chordOf(findFileShortcut);
  const side = position === "bottom" ? "top" : "bottom";
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <IconButton
        ref={buttonRef}
        size="chrome"
        label="New terminal"
        icon="add"
        shortcut={newTerminalShortcut}
        tooltipDisabled={open}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onNewTerminal}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openMenu();
        }}
        onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            event.stopPropagation();
            openMenu();
          }
        }}
      />
      <DropdownMenuContent
        anchor={buttonRef}
        side={side}
        align="start"
        sideOffset={4}
        aria-label="Open tab"
        finalFocus={() => {
          const activated = activatedItem.current;
          activatedItem.current = false;
          return activated ? false : buttonRef.current;
        }}
      >
        <DropdownMenuItem
          icon="terminal"
          aria-keyshortcuts={newTerminalChord}
          onClick={choose(onNewTerminal)}
        >
          New terminal
          {newTerminalChord !== undefined && (
            <DropdownMenuShortcut aria-hidden="true">{newTerminalChord}</DropdownMenuShortcut>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem
          icon="files"
          aria-keyshortcuts={openFilesChord}
          onClick={choose(onOpenFiles)}
        >
          Files
          {openFilesChord !== undefined && (
            <DropdownMenuShortcut aria-hidden="true">{openFilesChord}</DropdownMenuShortcut>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem
          icon="diff"
          aria-keyshortcuts={openChangesChord}
          onClick={choose(onOpenChanges)}
        >
          Diff
          {openChangesChord !== undefined && (
            <DropdownMenuShortcut aria-hidden="true">{openChangesChord}</DropdownMenuShortcut>
          )}
        </DropdownMenuItem>
        <DropdownMenuItem
          icon="find"
          aria-keyshortcuts={findFileChord}
          onClick={choose(onFindFile)}
        >
          Go to file…
          {findFileChord !== undefined && (
            <DropdownMenuShortcut aria-hidden="true">{findFileChord}</DropdownMenuShortcut>
          )}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
