import type { ChatVariantChoice } from "@corral/protocol/chat";

/** The picker's value for OpenCode's native `Default`, which no named variant can spell. */
export const DEFAULT_VARIANT_KEY = "\u0000default";

/** The picker's comparable value for a remembered or confirmed variant. */
export function variantChoiceKey(
  variant: ChatVariantChoice | string | null | undefined,
): string | undefined {
  if (variant === undefined) return undefined;
  // A confirmed native value is already a name; `null` is its explicit Default.
  if (variant === null) return DEFAULT_VARIANT_KEY;
  if (typeof variant === "string") return variant;
  return variant.kind === "default" ? DEFAULT_VARIANT_KEY : variant.name;
}

/** The choice a picker value names; only the Default sentinel is special. */
export function variantChoiceOf(key: string): ChatVariantChoice {
  return key === DEFAULT_VARIANT_KEY ? { kind: "default" } : { kind: "named", name: key };
}

/** Uppercases only the first letter, keeping provider-defined casing after it. */
export function capitalizeChoiceLabel(value: string): string {
  if (value === "") return value;
  return `${value[0]!.toUpperCase()}${value.slice(1)}`;
}

/** A reasoning level as a label rather than the lowercase slug the agent protocol carries. */
export function thinkingLevelLabel(level: string): string {
  return capitalizeChoiceLabel(level);
}

/**
 * What the picker shows for a variant value; native Default is a word. A custom variant whose own
 * name is `Default` needs a different label, or the two choices would be indistinguishable.
 */
export function variantChoiceLabel(key: string): string {
  if (key === DEFAULT_VARIANT_KEY) return "Default";
  return key === "Default" ? "Default (Custom)" : capitalizeChoiceLabel(key);
}

/** Default first, then the model's named variants in the agent's order. */
export function variantPickerKeys(variants: readonly string[] | undefined): string[] {
  return [DEFAULT_VARIANT_KEY, ...(variants ?? [])];
}
