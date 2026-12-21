import type { ComponentProps, ReactNode } from "react";
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cn } from "../lib/cn.ts";
import { type Button, buttonVariants } from "./button.tsx";
import { CompactTooltip, type TooltipShortcut } from "./tooltip.tsx";
import { Icon, type IconName } from "./icon.tsx";
import { Hint } from "./hint.tsx";

export interface IconButtonProps extends Omit<
  ComponentProps<typeof Button>,
  "aria-label" | "children" | "size" | "className"
> {
  /** The accessible name, and the tooltip's words unless `tooltip` gives more. */
  label: string;
  tooltip?: ReactNode;
  icon: IconName;
  size?: ComponentProps<typeof Button>["size"] | "chrome";
  shortcut?: TooltipShortcut | undefined;
  disabledReason?: string | undefined;
  /** Suppresses the tooltip while another surface owned by this control is open. */
  tooltipDisabled?: boolean | undefined;
  /** Turns the glyph while this control's work runs. */
  spin?: boolean | undefined;
}

export function IconButton({
  label,
  tooltip,
  icon,
  size = "icon",
  variant = "ghost",
  layout,
  shortcut,
  disabledReason,
  disabled,
  focusableWhenDisabled,
  tooltipDisabled,
  spin,
  ...props
}: IconButtonProps) {
  const unavailable = disabledReason !== undefined;
  const button = (
    <ButtonPrimitive
      data-slot={size === "chrome" ? undefined : "button"}
      className={
        size === "chrome" ? "visual-icon-button" : cn(buttonVariants({ size, variant, layout }))
      }
      aria-label={label}
      disabled={unavailable || disabled}
      focusableWhenDisabled={unavailable || focusableWhenDisabled}
      {...props}
    >
      <Icon name={icon} spin={spin} />
    </ButtonPrimitive>
  );
  return size === "chrome" || unavailable || shortcut !== undefined || tooltipDisabled === true ? (
    <CompactTooltip
      label={label}
      reason={disabledReason}
      shortcut={shortcut}
      disabled={tooltipDisabled}
    >
      {/*
       * A disabled button takes no pointer events, so the tooltip's trigger is the span around it
       * (T3's `SharedTooltipTrigger` does the same). The button keeps the accessible name.
       */}
      {unavailable ? <span className="inline-flex">{button}</span> : button}
    </CompactTooltip>
  ) : (
    <Hint content={tooltip ?? label}>{button}</Hint>
  );
}
