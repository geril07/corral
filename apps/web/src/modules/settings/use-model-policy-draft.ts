import type { ModelScope, ModelPolicy } from "@corral/protocol/models";
import { useState } from "react";
import { useAttempt } from "../../common/hooks/use-attempt.ts";
import { useModelPreferences } from "./model-catalog.ts";
import { useCorralClient } from "../connection/index.ts";
import {
  acknowledgeSavedPreferences,
  adoptWatchedPreferences,
  initialSavedPreferences,
  watchedRevisionIsOld,
  type SavedPreferences,
} from "./saved-preferences.ts";

export function useModelPolicyDraft(
  scope: ModelScope,
  onDirty: (value: boolean) => void,
  onBusy: (value: boolean) => void,
) {
  const client = useCorralClient();
  const latest = useModelPreferences(scope);
  const [saved, setSaved] = useState<SavedPreferences>(() =>
    initialSavedPreferences({ scope, revision: latest.revision, policy: latest.policy }),
  );
  const base = saved.current;
  const [policy, applyPolicy] = useState<ModelPolicy>(base.policy);
  const setPolicy = (next: ModelPolicy) => {
    applyPolicy(next);
    onDirty(JSON.stringify(next) !== JSON.stringify(base.policy));
  };
  const dirty = JSON.stringify(policy) !== JSON.stringify(base.policy);
  // A watched snapshot of a revision the acknowledgement replaced is not a conflict, even though
  // its opaque number differs from the saved one.
  const stale =
    dirty && !watchedRevisionIsOld(saved, latest.revision) && latest.revision !== base.revision;
  if (!dirty) {
    const next = adoptWatchedPreferences(saved, {
      scope,
      revision: latest.revision,
      policy: latest.policy,
    });
    if (next !== saved) {
      setSaved(next);
      applyPolicy(next.current.policy);
    }
  }
  const attempt = useAttempt();
  const save = () =>
    attempt.run(async () => {
      onBusy(true);
      try {
        const next = await client.connection.api.models.save({
          scope,
          revision: base.revision,
          policy,
        });
        setSaved((current) => acknowledgeSavedPreferences(current, next));
        applyPolicy(next.policy);
        onDirty(false);
      } finally {
        onBusy(false);
      }
    });
  const discard = () => {
    // Discard adopts what the watch really shows, through the same owner; a snapshot the last
    // acknowledgement replaced cannot pull the editor back to an older policy.
    const next = adoptWatchedPreferences(saved, {
      scope,
      revision: latest.revision,
      policy: latest.policy,
    });
    setSaved(next);
    applyPolicy(next.current.policy);
    onDirty(false);
    attempt.reset();
  };
  return {
    latest,
    base,
    policy,
    setPolicy,
    dirty,
    stale,
    save,
    discard,
    busy: attempt.pending,
    failed: attempt.failed,
  };
}
