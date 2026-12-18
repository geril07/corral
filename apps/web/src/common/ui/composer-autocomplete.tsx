import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { VISUAL_SURFACE_CLASS } from "./floating-surface.ts";

export type ComposerAutocompleteAnchor = NonNullable<PopoverPrimitive.Positioner.Props["anchor"]>;

export interface ComposerAutocompleteMenuItem {
  readonly key: string;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly meta?: string | undefined;
  readonly description?: string | undefined;
  readonly leading?: ReactNode | undefined;
}

export function composerAutocompleteOptionId(listId: string, index: number): string {
  return `${listId}-option-${index}`;
}

/**
 * The composer's caret-anchored completion popup. Base UI owns placement, collision, portal and
 * outside dismissal; focus stays in the editor, which points at the list through its active
 * descendant while Arrow/Enter/Escape are handled by the composer.
 */
export function ComposerAutocomplete({
  listId,
  open,
  anchor,
  items,
  activeIndex,
  listLabel,
  onActiveIndexChange,
  onSelect,
  onDismiss,
}: {
  listId: string;
  open: boolean;
  anchor: ComposerAutocompleteAnchor;
  items: readonly ComposerAutocompleteMenuItem[];
  activeIndex: number;
  listLabel: string;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: ComposerAutocompleteMenuItem, index: number) => void;
  onDismiss?: (() => void) | undefined;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const active = items.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), items.length - 1);
  useLayoutEffect(() => {
    if (!open || active < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(
        `[id="${CSS.escape(composerAutocompleteOptionId(listId, active))}"]`,
      )
      ?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId]);
  return (
    <PopoverPrimitive.Root
      open={open}
      modal={false}
      onOpenChange={(next) => {
        if (!next) onDismiss?.();
      }}
    >
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner
          anchor={anchor}
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          className="isolate z-50"
        >
          <PopoverPrimitive.Popup
            data-slot="composer-autocomplete"
            className={cn(VISUAL_SURFACE_CLASS, "visual-autocomplete")}
            initialFocus={false}
            finalFocus={false}
            onMouseDown={(event) => event.preventDefault()}
          >
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={listLabel}
              className="visual-autocomplete-list"
            >
              {items.map((item, index) => {
                const highlighted = index === active;
                return (
                  <div
                    key={item.key}
                    id={composerAutocompleteOptionId(listId, index)}
                    role="option"
                    aria-selected={highlighted}
                    aria-label={item.label}
                    data-highlighted={highlighted ? "" : undefined}
                    className="visual-autocomplete-option"
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => {
                      if (!highlighted) onActiveIndexChange(index);
                    }}
                    onClick={() => onSelect(item, index)}
                  >
                    {item.leading}
                    <span className="visual-autocomplete-label">{item.label}</span>
                    {item.hint !== undefined && (
                      <span className="visual-autocomplete-hint">{item.hint}</span>
                    )}
                    {item.description !== undefined && (
                      <span className="visual-autocomplete-description">{item.description}</span>
                    )}
                    {item.meta !== undefined && (
                      <span className="visual-autocomplete-meta">{item.meta}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
