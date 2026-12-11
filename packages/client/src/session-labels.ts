import { normalizeLabel } from "@corral/protocol/label";
import type { Session } from "@corral/protocol/rpc";

/**
 * What the sidebar and the tab strip call each session of one task: the name the user gave it,
 * or its natural one — a configured ACP agent's label, else its kind (`shell`, `claude`). Copies
 * of one kind share that natural label; the strip's numbered badge and their position tell them
 * apart, so the label never carries an index. `acpLabels` maps `acpAgents` ids to their labels;
 * a missing entry falls back to the kind rather than inventing a name.
 */
export function sessionLabels(
  sessions: readonly Session[],
  acpLabels?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const session of sessions) {
    const acpLabel =
      session.kind === "acp" && session.acpAgentId != null
        ? acpLabels?.get(session.acpAgentId)
        : undefined;
    labels.set(session.id, normalizeLabel(session.label) ?? acpLabel ?? session.kind);
  }
  return labels;
}
