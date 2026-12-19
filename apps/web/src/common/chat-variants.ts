import type { ChatVariantChoice } from "@corral/protocol/chat";

/** The picker's value for OpenCode's native `Default`, which no named variant can spell. */
export const DEFAULT_VARIANT_KEY = "\u0000default";

/** The picker's value for a level-based model's native `Default` (clears explicit level). */
export const DEFAULT_LEVEL_KEY = "\u0000level-default";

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
  if (level === DEFAULT_LEVEL_KEY) return "Default";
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

/** Default first, then the model's named variants; empty when it reports none. */
export function variantPickerKeys(variants: readonly string[] | undefined): string[] {
  if (variants === undefined || variants.length === 0) return [];
  return [DEFAULT_VARIANT_KEY, ...variants];
}

/** Default first, then the model's reported reasoning levels; empty when it reports none. */
export function levelPickerKeys(levels: readonly string[] | undefined): string[] {
  if (levels === undefined || levels.length === 0) return [];
  return [DEFAULT_LEVEL_KEY, ...levels];
}
