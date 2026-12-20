import { normalizeLabel } from "@corral/protocol/label";
import type { Session } from "@corral/protocol/rpc";

/**
 * What the sidebar and the tab strip call each session of one task: the name the user gave it,
 * or `"Chat"`. The agent kind stays on the tab's provider icon rather than its label.
 */
export function sessionLabels(sessions: readonly Session[]): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const session of sessions) {
    labels.set(session.id, normalizeLabel(session.label) ?? "Chat");
  }
  return labels;
}
