import { thinkingLevelLabel } from "./chat-variants.ts";

/**
 * The composer's thinking label: an explicit or remembered level uses its actual value; a native
 * default shows a reliably known effective level in parentheses; an unknown effective level is
 * plain Default; and an indeterminate configuration is Unknown.
 */
export function thinkingLabel(input: {
  explicitLevel?: string | null | undefined;
  effectiveLevel?: string | null | undefined;
  modelKnown: boolean;
}): string {
  if (
    input.explicitLevel !== undefined &&
    input.explicitLevel !== null &&
    input.explicitLevel !== ""
  )
    return thinkingLevelLabel(input.explicitLevel);
  if (!input.modelKnown) return "Unknown";
  if (
    input.effectiveLevel !== undefined &&
    input.effectiveLevel !== null &&
    input.effectiveLevel !== ""
  )
    return `Default (${thinkingLevelLabel(input.effectiveLevel)})`;
  return "Default";
}
