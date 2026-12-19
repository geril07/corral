# Web UI kit

Read this before changing the web or desktop UI. System boundaries are in
[Architecture](architecture.md); verification selection is in [AGENTS.md](../AGENTS.md#verification).

## Direction

The visual shell takes its dark and light baseline from OpenCode's `oc-2` theme; Corral owns its
compact sidebar geometry. T3 is the reference for structure and interaction where a matching
pattern exists. Orca may inform interactions, not a second color or control system.

[`global.css`](../apps/web/src/app/global.css) defines the oc-2 palette for CSS and Tailwind
([license](../apps/web/src/common/ui/visual-shell.LICENSE)). Use `bg-canvas`, `bg-layer-01`
through `bg-layer-03`, `text-foreground`, `text-muted-foreground`, `text-faint`, `border-border`,
`shadow-floating` and `status-working/done/error/blocked` roles. Keep kit recipes beside their
owners in `@layer components` so utilities win. Prefer the normal rem spacing scale; fixed
chrome uses `gap-chrome-row` and its named steps to stay fixed as type scales. Interface text scales per device;
the terminal keeps its own monospace role and does not follow interface text scale.

Chrome geometry the class scale cannot name lives in the kit as a length token (`--visual-band`,
`--chrome-row`), and a module names that token (`h-(--chrome-row)`) instead of writing a pixel value
into a class string. A module's own stylesheet is layout the module owns and may carry one-off
geometry; the gate reads class strings and kit `data-slot` selectors, not stylesheet values.

The supported desktop window starts at 1024×640; smaller layouts have not been decided. The
window floor is in [`apps/desktop/src/main.ts`](../apps/desktop/src/main.ts).

## Boundary

Interactive primitives live in [`common/ui`](../apps/web/src/common/ui/). Modules compose them
and choose named variants; they do not import Base UI, cmdk or icons directly, restyle controls
with class/style overrides, select kit `data-slot` markers, or pass opaque prop spreads. Add a
kit variant for a demonstrated need rather than wrapping a control to bypass its boundary.
Modules own structural layout and semantic content. Keep the UI-boundary lint and
[`check-web-ui.mjs`](../scripts/check-web-ui.mjs) gates enabled.

Base UI owns popup placement, collision handling, dismissal, keyboard navigation and focus
restoration. Preserve the same accessible behavior for custom compositions instead of adding a
parallel document-level popup lifecycle.

## Foundations

- **Focus:** keyboard focus must be visible, including inside scrolling rows and containers.
  Accessible names remain available when visible text truncates. Dismissing a dialog or menu
  returns focus to its opener or the active work surface.
- **Keyboard:** ordinary typing and IME composition belong to the focused input. Terminal keys
  belong to the PTY; the configurable prefix provides a way out. Browser-reserved shortcuts are
  not a promise the web client can keep.
- **Input preservation:** opening Settings must not destroy the mounted workspace, terminal
  attachments or drafts. Failed creation and refused sends retain the user's input.
- **Motion:** all timings, curves and scales live in
  [`motion.css`](../apps/web/src/common/ui/motion.css) (`--motion-*`, exposed to Tailwind via
  `duration-(--motion-*)` and `ease-enter` / `ease-exit` in `@theme inline`) and are enforced in
  both TSX and CSS by [`check-web-ui.mjs`](../scripts/check-web-ui.mjs). Interactive chrome
  (hover, pressed buttons, rows, tabs, chat folds) is instant (`0ms`). Overlays (tooltips,
  popups, dialogs) use Base UI `data-starting-style` / `data-ending-style` CSS transitions with
  both enter and exit motion (`exit <= enter`, opacity + subtle scale, no slide). Do not animate
  dialog geometry when interface scale changes, and keep popup teardown and focus restoration
  bounded. Decorative loops are forbidden; only active-work indicators (`spinner`,
  `text-shimmer`, refresh) may loop while work is running, and every transition or loop must
  respect `prefers-reduced-motion`.
- **Feedback:** copy confirmations and workspace feedback use the window's bottom-right toast
  stack (`common/ui/toast.tsx`). Draft discard Undo and device-local draft storage warnings do
  not time out. Config problems and the prefix hint stay in the shell chrome, connection
  problems in the connection banner, and local errors and Retry stay with the control, pane
  or dialog that can recover them. The path picker keeps its dialog-local feedback.
- **Density:** use the kit's semantic type, spacing, radius and control roles rather than
  feature-specific copies. A monospace family is a role, not a font size.
- **Accessibility tradeoff:** the current visual direction intentionally keeps non-text
  hairlines below the 3:1 contrast target. Do not mistake that documented exception for a general
  license to reduce control or text contrast.

The kit owns the actual values and component recipes. A change in placement or a CSS value does
not by itself require a prose inventory update.
