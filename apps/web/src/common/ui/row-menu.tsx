import { ContextMenu } from "@base-ui/react/context-menu";
import type { ReactElement, ReactNode } from "react";
import { VISUAL_SURFACE_CLASS } from "./floating-surface.ts";
import { Hint } from "./hint.tsx";

/** The popup of a row's secondary actions, shared by RowMenu and a row that owns its own trigger. */
export function RowMenuPopup({
  label,
  side = "bottom",
  children,
}: {
  label: string;
  /** A menu opened from a strip at the bottom of the pane opens upward instead of over it. */
  side?: "top" | "bottom";
  children: ReactNode;
}) {
  return (
    <ContextMenu.Portal>
      <ContextMenu.Positioner className="isolate z-50 outline-none" side={side} sideOffset={4}>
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
}: {
  trigger: ReactElement;
  label: string;
  hint?: ReactNode;
  side?: "top" | "bottom";
  children: ReactNode;
}) {
  const target = <ContextMenu.Trigger render={trigger} />;
  return (
    <ContextMenu.Root>
      {/* A hint-less row keeps its own tooltips: an empty provider around the trigger would take
          the hover first and the trigger's nested hint would never open. */}
      {hint === undefined ? target : <Hint content={hint}>{target}</Hint>}
      <RowMenuPopup label={label} side={side}>
        {children}
      </RowMenuPopup>
    </ContextMenu.Root>
  );
}
