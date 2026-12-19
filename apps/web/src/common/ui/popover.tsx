import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { cn } from "../lib/cn.ts";
import { Button } from "./button.tsx";

function Popover(props: PopoverPrimitive.Root.Props) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />;
}

function PopoverTrigger(props: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

function PopoverButton(props: PopoverPrimitive.Trigger.Props) {
  return <PopoverTrigger render={<Button type="button" variant="ghost" size="xs" />} {...props} />;
}

function PopoverContent({
  align = "center",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  className,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<PopoverPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset">) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        className="isolate z-50 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            "visual-popover-surface max-h-(--available-height) w-64 max-w-(--available-width) overflow-auto rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-floating outline-none",
            className,
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

function PopoverTitle(props: PopoverPrimitive.Title.Props) {
  return <PopoverPrimitive.Title data-slot="popover-title" {...props} />;
}

function PopoverDescription(props: PopoverPrimitive.Description.Props) {
  return <PopoverPrimitive.Description data-slot="popover-description" {...props} />;
}

export { Popover, PopoverButton, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger };
