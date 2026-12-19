import type { ChatModelRef } from "@corral/protocol/chat";
import type { ModelContext } from "@corral/protocol/models";
import type { AgentKind, LaunchSnapshot } from "@corral/protocol/rpc";
import type { ReactNode } from "react";
import { useOptionalCorralClient } from "../connection/index.ts";
import { modelDisplayName } from "../sessions/index.ts";
import { useModelCatalog } from "../settings/index.ts";

export function sameModelRef(
  left: ChatModelRef | null | undefined,
  right: ChatModelRef | null | undefined,
): boolean {
  return left != null && right != null && left.provider === right.provider && left.id === right.id;
}

export function launchModelRef(launch: LaunchSnapshot | null | undefined): ChatModelRef | null {
  if (launch == null) return null;
  if (launch.expectedModel !== undefined) return launch.expectedModel;
  if (launch.model == null) return null;
  return { provider: launch.provider, id: launch.model };
}

function CatalogModelName({
  modelRef,
  knownName,
  agent,
  context,
  profileId,
  profileRevision,
  acpAgentId,
  children,
}: {
  modelRef: ChatModelRef;
  knownName: string | undefined;
  agent: AgentKind;
  context: ModelContext;
  profileId: string | null | undefined;
  profileRevision: string | null | undefined;
  acpAgentId: string | null | undefined;
  children: (name: string | undefined) => ReactNode;
}) {
  const catalog = useModelCatalog(
    {
      scope: { kind: agent, profileId: profileId ?? null },
      context,
      ...(profileRevision == null ? {} : { expectedProfileRevision: profileRevision }),
      ...(acpAgentId == null ? {} : { acpAgentId }),
    },
    knownName === undefined,
  );
  const matched =
    knownName !== undefined || catalog.catalog === undefined
      ? undefined
      : catalog.catalog.models.find((candidate) => sameModelRef(candidate, modelRef));
  const name = knownName ?? (matched === undefined ? undefined : modelDisplayName(matched));
  return <>{children(name)}</>;
}

/** Resolves a model's display name from state or the shared catalog without a raw-id fallback. */
export function ResolvedModelName({
  modelRef,
  knownName,
  agent,
  context,
  profileId,
  profileRevision,
  acpAgentId,
  children,
}: {
  modelRef: ChatModelRef | null;
  knownName: string | undefined;
  agent: AgentKind;
  context: ModelContext;
  profileId?: string | null | undefined;
  profileRevision?: string | null | undefined;
  acpAgentId?: string | null | undefined;
  children: (name: string | undefined) => ReactNode;
}) {
  const client = useOptionalCorralClient();
  if (client === undefined || knownName !== undefined || modelRef === null)
    return <>{children(knownName)}</>;
  return (
    <CatalogModelName
      modelRef={modelRef}
      knownName={knownName}
      agent={agent}
      context={context}
      profileId={profileId}
      profileRevision={profileRevision}
      acpAgentId={acpAgentId}
    >
      {children}
    </CatalogModelName>
  );
}
