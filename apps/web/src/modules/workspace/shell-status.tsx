import type { ReactNode } from "react";
import { focusAreaProps } from "../../common/focus/index.ts";
import { Badge, Kbd } from "../../common/ui/index.ts";
import { ConfigProblemsNotice, useConfig } from "../keymap/index.ts";

export interface ShellStatusProps {
  placement: "footer" | "strip";
  armed: boolean;
  /** The disarmed hint's chord; only the footer's row has room for it. */
  prefix: string;
  onOpenConfigProblems: (opener?: HTMLElement) => void;
  /** The footer's controls; the strip has none. */
  actions?: ReactNode;
}

/**
 * The shell's prefix and config status, in the two places the pane leaves
 * it: the sidebar footer while the sidebar is shown, and a strip above the main content while it
 * is hidden. Only config problems own the strip's row; the armed-prefix badge floats
 * at the main surface's top-end, so arming the prefix never resizes the terminal.
 *
 * The connection is not here. A lost server is reported in `ConnectionBanner` above the working
 * area, where the user's work is, and serves both sidebar states (T3,
 * `useSystemComposerBanners.tsx`).
 */
export function ShellStatus({
  placement,
  armed,
  prefix,
  onOpenConfigProblems,
  actions,
}: ShellStatusProps) {
  const { problems } = useConfig();
  if (placement === "footer") {
    return (
      <footer
        data-slot="shell-status"
        data-placement="footer"
        className="shrink-0 border-t border-border"
      >
        {/* The band less its own rule: the row is 40 px tall in total, the same as the tab band
            beside it, so their rules meet on one line. */}
        <div className="flex h-(--visual-footer-row) min-w-0 items-center gap-0.5 pl-0.5 pr-2">
          {actions}
          {problems.length > 0 && (
            <span {...focusAreaProps("status", "Config problems")}>
              <ConfigProblemsNotice onOpen={onOpenConfigProblems} />
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            {armed ? <ArmedBadge prefix={prefix} /> : <Kbd>{prefix}</Kbd>}
          </span>
        </div>
      </footer>
    );
  }
  // Only a persistent problem owns a row. Arming the prefix is transient, so its badge floats at
  // the main surface's top-end: no empty band while nothing is wrong, and no terminal resize when
  // a human-speed chord arms the prefix.
  if (problems.length === 0) {
    if (!armed) return null;
    return (
      <div
        data-slot="shell-status"
        data-placement="strip"
        className="pointer-events-none absolute end-2 top-2 z-30 flex"
      >
        <ArmedBadge prefix={prefix} />
      </div>
    );
  }
  return (
    <div
      data-slot="shell-status"
      data-placement="strip"
      className="flex h-(--chrome-row) min-w-0 shrink-0 items-center gap-1 border-b border-border px-2"
    >
      <span {...focusAreaProps("status", "Config problems")}>
        <ConfigProblemsNotice onOpen={onOpenConfigProblems} />
      </span>
      {armed && (
        <span className="ml-auto flex shrink-0">
          <ArmedBadge prefix={prefix} />
        </span>
      )}
    </div>
  );
}

/**
 * The armed prefix, named for a screen reader and identical in both placements. The primary chip
 * reads as armed rather than as the disarmed hint, while naming the chord the next key completes.
 */
function ArmedBadge({ prefix }: { prefix: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1" role="status" aria-label="prefix mode">
      <Badge variant="default" size="compact">
        {prefix}
      </Badge>
    </span>
  );
}
