import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatModelRef } from "@corral/protocol/chat";
import type { ModelContext } from "@corral/protocol/models";
import type { AgentKind, LaunchSnapshot } from "@corral/protocol/rpc";
import {
  DEFAULT_VARIANT_KEY,
  thinkingLevelLabel,
  variantChoiceKey,
  variantChoiceLabel,
} from "../../common/chat-variants.ts";
import { thinkingLabel } from "../../common/thinking-label.ts";
import { AgentIcon } from "../../common/ui/index.ts";
import { modelDisplayName } from "../sessions/index.ts";
import {
  knownModelDisplayName,
  launchModelRef,
  ResolvedModelName,
  sameModelRef,
} from "./model-name.tsx";

function stoppedReasoning(
  snapshot: ChatStoreSnapshot,
  variants: boolean,
  showReasoning: boolean,
): string | undefined {
  if (!showReasoning) return undefined;
  const state = snapshot.state;
  const selection = state.selection ?? null;
  const applied = state.model;
  if (variants) {
    if (selection?.variant !== undefined) {
      const key = variantChoiceKey(selection.variant);
      return key === undefined ? undefined : variantChoiceLabel(key);
    }
    if (selection !== null) {
      if (sameModelRef(selection.model, applied) && state.variant !== undefined) {
        const key = variantChoiceKey(state.variant);
        return key === undefined ? undefined : variantChoiceLabel(key);
      }
      return variantChoiceLabel(DEFAULT_VARIANT_KEY);
    }
    if (state.variant === undefined) return undefined;
    const key = variantChoiceKey(state.variant);
    return key === undefined ? undefined : variantChoiceLabel(key);
  }
  const selectedLevel = selection?.level ?? null;
  if (selection !== null && selectedLevel !== null) return thinkingLevelLabel(selectedLevel);
  if (selection !== null) {
    if (sameModelRef(selection.model, applied) && state.reasoning !== null)
      return thinkingLabel({ effectiveLevel: state.reasoning, modelKnown: true });
    return thinkingLabel({ modelKnown: true });
  }
  if (state.reasoning !== null)
    return thinkingLabel({ effectiveLevel: state.reasoning, modelKnown: true });
  return undefined;
}

export function ConfirmedModel({
  snapshot,
  agent,
  variants,
  showReasoning,
  launch,
  context,
  profileId,
  profileRevision,
  acpAgentId,
}: {
  snapshot: ChatStoreSnapshot;
  agent: AgentKind;
  variants: boolean;
  showReasoning: boolean;
  launch?: LaunchSnapshot | null | undefined;
  context: ModelContext;
  profileId?: string | null | undefined;
  profileRevision?: string | null | undefined;
  acpAgentId?: string | null | undefined;
}) {
  const selection = snapshot.state.selection ?? null;
  const applied = snapshot.state.model;
  const modelRef: ChatModelRef | null = selection?.model ?? applied ?? launchModelRef(launch);
  const listed =
    modelRef === null
      ? undefined
      : snapshot.state.models.find((candidate) => sameModelRef(candidate, modelRef));
  const knownName = knownModelDisplayName(applied, listed, modelRef);
  const fallbackName =
    applied !== null && sameModelRef(applied, modelRef)
      ? modelDisplayName(applied)
      : listed === undefined
        ? undefined
        : modelDisplayName(listed);
  const reasoning = stoppedReasoning(snapshot, variants, showReasoning);
  return (
    <ResolvedModelName
      modelRef={modelRef}
      knownName={knownName}
      fallbackName={fallbackName}
      agent={agent}
      context={context}
      profileId={profileId}
      profileRevision={profileRevision}
      acpAgentId={acpAgentId}
    >
      {(name) =>
        name === undefined ? null : (
          <>
            <span
              className="flex items-center gap-1.5 px-2 text-sm text-muted-foreground"
              aria-label={`Model ${name}`}
            >
              <AgentIcon kind={agent} size="chrome" />
              <span className="max-w-48 truncate">{name}</span>
            </span>
            {reasoning !== undefined && (
              <span
                className="px-2 text-sm text-muted-foreground"
                aria-label={`${variants ? "Variant" : "Reasoning"} ${reasoning}`}
              >
                {reasoning}
              </span>
            )}
          </>
        )
      }
    </ResolvedModelName>
  );
}
