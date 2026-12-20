import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type { ComponentProps, MouseEvent } from "react";
import { activationFromMouse, type LinkActivation } from "../lib/link-activation.ts";
import { cn } from "../lib/cn.ts";

export type ContextChipKind = "file" | "skill" | "context" | "neutral";
export type ContextChipState = "default" | "unresolved" | "invalid";

export interface ContextChipProps extends useRender.ComponentProps<"span"> {
  kind?: ContextChipKind | undefined;
  state?: ContextChipState | undefined;
  /** Renders the chip as an accessible button that calls this handler on click. */
  onActivate?: ((activation: LinkActivation) => void) | undefined;
}

/** Inline chip for workspace file mentions, skill invocations, and context references. */
export function ContextChip({
  className,
  kind = "neutral",
  state = "default",
  onActivate,
  render,
  ...props
}: ContextChipProps) {
  const interactive = onActivate !== undefined;
  const resolvedRender = render ?? (interactive ? <button type="button" /> : undefined);
  const defaultProps = {
    className: cn("visual-context-chip", className),
    "data-slot": "context-chip",
    "data-kind": kind,
    "data-state": state === "default" ? undefined : state,
    ...(interactive
      ? {
          onMouseDown: (event: MouseEvent<HTMLElement>) => {
            if (event.button === 1) event.preventDefault();
          },
          onAuxClick: (event: MouseEvent<HTMLElement>) => {
            if (event.button !== 1) return;
            event.preventDefault();
            onActivate("alternate");
          },
          onClick: (event: MouseEvent<HTMLElement>) => {
            if (event.button !== 0) return;
            const activation = activationFromMouse(event);
            if (activation === undefined) return;
            onActivate(activation);
          },
        }
      : {}),
  };
  return useRender({
    defaultTagName: "span",
    props: mergeProps<"span">(defaultProps, props),
    render: resolvedRender,
  });
}

export function ContextChipLabel({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn("visual-context-chip-label", className)}
      data-slot="context-chip-label"
      {...props}
    />
  );
}

export function ContextChipSuffix({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn("visual-context-chip-suffix", className)}
      data-slot="context-chip-suffix"
      {...props}
    />
  );
}
