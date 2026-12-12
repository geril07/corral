import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Without the kit's theme extensions, merging a named step leaves the default utility in place.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      spacing: [
        "chrome",
        "chrome-half",
        "chrome-tight",
        "chrome-row",
        "chrome-control",
        "chrome-panel",
        "chrome-section",
        "chrome-icon",
        "chrome-bar",
      ],
      radius: ["chrome", "field", "tag"],
      "font-weight": ["book", "label", "title"],
      text: ["caption", "body", "title", "chrome", "chrome-caption"],
    },
  },
});

/** Merge class names, with later Tailwind utilities winning over earlier ones. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
