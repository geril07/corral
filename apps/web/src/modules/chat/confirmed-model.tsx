import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import {
  thinkingLevelLabel,
  variantChoiceKey,
  variantChoiceLabel,
} from "../../common/chat-variants.ts";
import type { AgentKind } from "@corral/protocol/rpc";
import { AgentIcon } from "../../common/ui/index.ts";

export function ConfirmedModel({
  snapshot,
  agent,
  variants,
}: {
  snapshot: ChatStoreSnapshot;
  agent: AgentKind;
  variants: boolean;
}) {
  const variant = variantChoiceKey(snapshot.state.variant);
  const reasoning = variants
    ? variant === undefined
      ? undefined
      : variantChoiceLabel(variant)
    : snapshot.state.reasoning == null
      ? undefined
      : thinkingLevelLabel(snapshot.state.reasoning);
  return (
    <>
      {" "}
      {snapshot.state.model !== null && (
        <span
          className="flex items-center gap-1.5 px-2 text-sm text-muted-foreground"
          aria-label={`Model ${snapshot.state.model.name}, confirmed by the agent`}
        >
          <AgentIcon kind={agent} size="chrome" />
          <span className="max-w-48 truncate">{snapshot.state.model.name}</span>
        </span>
      )}
      {reasoning !== undefined && (
        <span
          className="px-2 text-sm text-muted-foreground"
          aria-label={`${variants ? "Variant" : "Reasoning"} ${reasoning}, confirmed by the agent`}
        >
          {reasoning}
        </span>
      )}
    </>
  );
}
