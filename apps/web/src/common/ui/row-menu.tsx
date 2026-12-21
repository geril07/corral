import { ContextMenu } from "@base-ui/react/context-menu";
import { useState, type ReactElement, type ReactNode } from "react";
import { VISUAL_SURFACE_CLASS } from "./floating-surface.ts";
import { Hint } from "./hint.tsx";

export type RowMenuAnchor = NonNullable<ContextMenu.Positioner.Props["anchor"]>;

/** The popup of a row's secondary actions, shared by RowMenu and a row that owns its own trigger. */
export function RowMenuPopup({
  label,
  side = "bottom",
  anchor,
  children,
}: {
  label: string;
  /** A menu opened from a strip at the bottom of the pane opens upward instead of over it. */
  side?: "top" | "bottom";
  anchor?: RowMenuAnchor | undefined;
  children: ReactNode;
}) {
  return (
    <ContextMenu.Portal>
      <ContextMenu.Positioner
        className="isolate z-50 outline-none"
        side={side}
        sideOffset={4}
        anchor={anchor}
      >
        <ContextMenu.Popup aria-label={label} className={VISUAL_SURFACE_CLASS}>
          {children}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  );
}

/** Secondary row actions need no permanent trigger or empty action gutter. */
export function RowMenu({
  trigger,
  label,
  hint,
  side = "bottom",
  children,
  renderMenu,
}: {
  trigger: ReactElement;
  label: string;
  hint?: ReactNode;
  side?: "top" | "bottom";
  children?: ReactNode;
  renderMenu?: (() => ReactNode) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const target = <ContextMenu.Trigger render={trigger} />;
  return (
    <ContextMenu.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
      }}
    >
      {/* A hint-less row keeps its own tooltips: an empty provider around the trigger would take
          the hover first and the trigger's nested hint would never open. */}
      {hint === undefined ? target : <Hint content={hint}>{target}</Hint>}
      {open && (
        <RowMenuPopup label={label} side={side}>
          {renderMenu === undefined ? children : renderMenu()}
        </RowMenuPopup>
      )}
    </ContextMenu.Root>
  );
}

/** A controlled menu anchored to a row or cursor position for lists that hoist one shared menu. */
export function AnchoredRowMenu({
  anchor,
  label,
  side = "bottom",
  onClose,
  children,
}: {
  anchor: RowMenuAnchor;
  label: string;
  side?: "top" | "bottom";
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <ContextMenu.Root
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <RowMenuPopup anchor={anchor} label={label} side={side}>
        {children}
      </RowMenuPopup>
    </ContextMenu.Root>
  );
}
