import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type { ComponentProps } from "react";
import { cn } from "../lib/cn.ts";

export type ContextChipKind = "file" | "skill" | "context" | "neutral";
export type ContextChipState = "default" | "unresolved" | "invalid";

export interface ContextChipProps extends useRender.ComponentProps<"span"> {
  kind?: ContextChipKind | undefined;
  state?: ContextChipState | undefined;
  /** Renders the chip as an accessible button that calls this handler on click. */
  onActivate?: (() => void) | undefined;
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
    ...(interactive ? { onClick: onActivate } : {}),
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
