import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/cn.ts";

const textareaVariants = cva("visual-textarea w-full", {
  variants: {
    frame: {
      composer: "",
    },
    layout: {
      default: "field-sizing-content min-h-16 resize-none",
      // The new-task prompt rests at four lines and grows to half the view.
      prompt: "field-sizing-content min-h-24 max-h-[50cqh] resize-none px-4 py-3",
      // The chat composer rests at two lines and grows to 13 rem before it scrolls.
      chat: "field-sizing-content min-h-14 max-h-52 resize-none overflow-y-auto px-4 py-3",
      // Annotation slots sit inside @pierre/diffs' ResizeObserver: intrinsic sizing here makes every
      // keystroke flush a CodeView render and layout pass, so this layout keeps a fixed scroll box.
      comment: "min-h-18 max-h-48 resize-y overflow-y-auto px-2 py-1.5 text-xs",
    },
  },
  defaultVariants: {
    layout: "default",
  },
});

function Textarea({
  className,
  layout,
  frame,
  ...props
}: React.ComponentProps<"textarea"> & VariantProps<typeof textareaVariants>) {
  return (
    <textarea
      data-slot="textarea"
      data-frame={frame}
      className={cn(textareaVariants({ layout, frame, className }))}
      {...props}
    />
  );
}

export { Textarea, textareaVariants };
