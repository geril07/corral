import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn.ts";

export function ContentLane({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex w-full max-w-[46rem] flex-col", className)}>{children}</div>;
}

/**
 * A block whose maximum height the browser measured (the Settled shelf is one measured page). The
 * measurement belongs to its caller; a raw inline style belongs to the kit.
 */
export function MeasuredBox({
  maxHeight,
  className,
  children,
  ...props
}: ComponentProps<"div"> & { maxHeight: number }) {
  return (
    <div {...props} className={className} style={{ maxHeight }}>
      {children}
    </div>
  );
}

/** A fixed-height virtualized slice positioned by `offset` inside a `totalHeight` track. */
export function VirtualWindow({
  totalHeight,
  offset,
  children,
}: {
  totalHeight: number;
  offset: number;
  children: ReactNode;
}) {
  return (
    <div className="relative" style={{ height: totalHeight }}>
      <div style={{ transform: `translateY(${offset}px)` }}>{children}</div>
    </div>
  );
}
