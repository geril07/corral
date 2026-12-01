import { describeError } from "@corral/client/rpc-errors";
import { profileChanged } from "@corral/client/launch-messages";
import type {
  AgentAvailability,
  AgentSettings,
  LaunchProfile,
  ResolvedTaskSettings,
  TaskView,
} from "@corral/protocol/config";
import type { ModelContext } from "@corral/protocol/models";
import type { AgentKind } from "@corral/protocol/rpc";
import { useState, type RefObject } from "react";
import {
  AgentLaunchPicker,
  ChatSupportNotice,
  LaunchViewControls,
} from "./agent-launch-picker.tsx";
import {
  chatSupportFor,
  defaultLaunch,
  launchChoice,
  launchKey,
  launchProblem,
  type AgentLaunchChoice,
  type LaunchSelection,
} from "./launch-choice.ts";
import { describeLaunchError, launchErrorCode } from "./launch-error.ts";

const NO_AGENT_AVAILABILITY: readonly AgentAvailability[] = [];

interface AgentPickerProps {
  context?: ModelContext | undefined;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  settings: ResolvedTaskSettings;
  chatDrivers: readonly AgentKind[];
  capabilitiesReady: boolean;
  /** The latest capabilities question failed; `chatDrivers` may then be an earlier answer. */
  capabilitiesFailed?: boolean | undefined;
  onRetryCapabilities?: (() => void) | undefined;
  /** What the host says each agent can be; support stays unknown without an entry. */
  agentAvailability?: readonly AgentAvailability[] | undefined;
  anchor?: RefObject<HTMLElement | null> | undefined;
  onStart: (choice: AgentLaunchChoice) => Promise<void>;
  onClose: () => void;
}

export function AgentPicker({
  context,
  profiles,
  agents,
  settings,
  chatDrivers,
  capabilitiesReady,
  capabilitiesFailed = false,
  onRetryCapabilities,
  agentAvailability = NO_AGENT_AVAILABILITY,
  anchor,
  onStart,
  onClose,
}: AgentPickerProps) {
  const [selection, setSelection] = useState<LaunchSelection>(
    () => defaultLaunch(settings, profiles, agents) ?? { kind: "claude", profile: null, model: "" },
  );
  const [view, setView] = useState<TaskView>();
  const [failure, setFailure] = useState<string>();
  const [conflicted, setConflicted] = useState<string>();
  const [busy, setBusy] = useState(false);
  const wanted = view ?? settings.view.value;
  const support = chatSupportFor(selection.kind, chatDrivers, agentAvailability, capabilitiesReady);
  // Unknown chat keeps the chosen view visible but unsendable; confirmed absence falls back to
  // the terminal as before. Neither path waits for the detailed answer before offering Terminal.
  const unknownChat = wanted === "chat" && support === "unknown";
  const effectiveView = wanted === "terminal" || support === "unsupported" ? "terminal" : "chat";
  const error =
    launchProblem(selection, profiles, agents) ??
    (conflicted === launchKey(selection) ? profileChanged(selection.profile?.name ?? "") : failure);
  const submit = (target: LaunchSelection) => {
    if (
      busy ||
      unknownChat ||
      launchProblem(target, profiles, agents) ||
      conflicted === launchKey(target)
    )
      return;
    setFailure(undefined);
    setBusy(true);
    const targetSupport = chatSupportFor(
      target.kind,
      chatDrivers,
      agentAvailability,
      capabilitiesReady,
    );
    // `unknownChat` already held an unconfirmed Chat above; only a known support answer chooses
    // Chat, and a known absence keeps the existing terminal fallback.
    const targetView =
      wanted === "terminal" || targetSupport === "unsupported" ? "terminal" : "chat";
    void onStart({ ...launchChoice(target), view: targetView })
      .catch((caught: unknown) => {
        if (launchErrorCode(caught) === "LAUNCH_PROFILE_CHANGED") setConflicted(launchKey(target));
        else setFailure(describeLaunchError(caught) ?? describeError(caught));
      })
      .finally(() => setBusy(false));
  };
  return (
    <AgentLaunchPicker
      title="New agent session"
      context={context}
      anchor={anchor}
      profiles={profiles}
      agents={agents}
      selection={selection}
      defaultSelection={defaultLaunch(settings, profiles, agents)}
      onChange={(next, reason) => {
        setSelection(next);
        setFailure(undefined);
        if (reason === "instance") setConflicted(undefined);
      }}
      onCommit={submit}
      onClose={() => {
        if (!busy) onClose();
      }}
      error={error}
      blocked={
        !!launchProblem({ ...selection, model: "" }, profiles, agents) ||
        conflicted === launchKey(selection)
      }
      busy={busy}
      footer={
        <>
          <LaunchViewControls
            value={effectiveView}
            support={support}
            disabled={busy}
            onChange={setView}
          />
          <ChatSupportNotice
            support={support}
            failed={capabilitiesFailed}
            onRetry={onRetryCapabilities}
          />
        </>
      }
    />
  );
}
