import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/cn.ts";

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-(--control-radius) border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap select-none focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none data-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        // A transcript activity row: text and glyph only, so a row never paints a band — an open
        // fold included; the disclosure is the affordance (`ActivityRow`), not a background.
        activity: "hover:bg-transparent aria-expanded:bg-transparent",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 dark:bg-destructive/20 dark:hover:bg-destructive/30",
        link: "text-primary-text underline-offset-4 hover:underline",
        // A control that floats over content rather than sitting in a row: the composer's way back
        // to the transcript's end. The kit's stylesheet owns its box, fill and elevation, which an
        // OpenCode-derived control needs and the class scale cannot name.
        floating: "visual-floating-control",
      },
      layout: {
        default: "",
        // A full-width row inside a scroll container rings inset, so the strip cannot clip it.
        tree: "min-w-0 flex-1 justify-start overflow-hidden text-left focus-visible:ring-inset",
        navigation:
          "w-full min-w-0 justify-start overflow-hidden text-left focus-visible:ring-inset",
        // A settings category row: the rail's 32 px row recipe, full width. `text-align` is the
        // unlayered stylesheet's; the flex
        // alignment stays here because that block sets no `justify-content`.
        category:
          "visual-settings-category w-full min-w-0 justify-start overflow-hidden focus-visible:ring-inset",
        // A settings search result: a two-line row filling the rail's results list; the option
        // owns the highlight and passes it as `data-highlighted`.
        result: "visual-settings-result w-full min-w-0 overflow-hidden focus-visible:ring-inset",
        // A settings card list row: a two-line row filling its card, divided by the caller; its
        // focus is the shell's inset outline, not the stock ring.
        "picker-row":
          "visual-settings-picker-row w-full min-w-0 overflow-hidden focus-visible:ring-0",
        model: "min-w-0 max-w-64 justify-start overflow-hidden text-left",
        // The import picker's icon rail: one square radio row, selection marked by the kit's bar.
        rail: "model-picker-instance",
        // A plain text control in a context row: content width up to a readable bound, then truncates.
        text: "min-w-0 max-w-64 justify-start overflow-hidden text-left",
        // A session tab takes its content width up to 200 px and the strip's height, then truncates.
        tab: "h-full min-w-0 max-w-50 justify-start overflow-hidden text-left focus-visible:ring-inset",
        // A transcript activity row sizes to its content, so the disclosure sits next to the label
        // instead of at the lane's edge (OpenCode's `BasicTool` trigger is `flex: 0 1 auto`); the
        // inset ring stays because it lives in the timeline's scroll container.
        activity:
          "group/activity w-fit max-w-full min-w-0 justify-start overflow-hidden text-left focus-visible:ring-inset",
        // A message's action control: bare and inline under the message, inside the timeline's
        // scroll container, so the inset ring is what the transcript's edge cannot cut (T3's
        // `MessageCopyButton`, whose Button base rings inset).
        message: "focus-visible:ring-inset",
      },
      size: {
        default:
          "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 px-2.5 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // Two-line sidebar task row: 52 px, content decides the rest.
        row: "min-h-13 gap-2 px-2 py-1.5",
        // A transcript activity row keeps its icon in a 24 px slot and takes 4 px of air above and
        // below, so consecutive rows read as a list rather than a stack of bands.
        activity: "min-h-6 gap-1.5 px-0.5 py-1 text-sm leading-relaxed",
        icon: "size-8",
        "icon-micro": "size-5 rounded-sm p-0 [&_svg:not([class*='size-'])]:size-3",
        "icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-7",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  layout = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, layout, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
