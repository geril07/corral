import { ACTION_IDS, DIRECT_ACTION_IDS, DIRECT_ACTION_LABELS } from "@corral/client/resolve-keymap";
import { Kbd } from "../../common/ui/index.ts";
import { ACTION_LABELS, formatBinding, problemAtPath, useConfig } from "../keymap/index.ts";
import { SettingsCard, SettingsRow } from "./settings-primitives.tsx";

/**
 * Every action with the key it currently runs from, and why a file entry fell back to it. The
 * reason is the client's own problem at `keys.bindings.<action>` / `keys.direct.<action>`; nothing
 * here finds conflicts.
 */
export function KeyboardSection() {
  const { keymap, problems } = useConfig();
  return (
    <>
      <SettingsCard>
        <SettingsRow
          id="settings-keyboard-prefix"
          title="Prefix"
          description="The chord that starts a key sequence"
          control={<Kbd>{keymap.prefix}</Kbd>}
        />
        {ACTION_IDS.map((action) => {
          const binding = formatBinding(keymap, action);
          const problem = problemAtPath(problems, `keys.bindings.${action}`);
          return (
            <SettingsRow
              key={action}
              id={`settings-keyboard-binding-${action}`}
              title={ACTION_LABELS[action]}
              description={problem?.message}
              control={
                binding === "unbound" ? (
                  <span className="min-w-0 text-muted-foreground font-mono text-xs leading-4 wrap-anywhere text-end">
                    unbound
                  </span>
                ) : (
                  <Kbd>{binding}</Kbd>
                )
              }
            />
          );
        })}
      </SettingsCard>
      <SettingsCard title="Direct commands" note="mod = Cmd on macOS, Ctrl elsewhere">
        {DIRECT_ACTION_IDS.map((action) => {
          const binding = keymap.direct[action];
          const problem = problemAtPath(problems, `keys.direct.${action}`);
          return (
            <SettingsRow
              key={action}
              id={`settings-keyboard-direct-${action}`}
              title={DIRECT_ACTION_LABELS[action]}
              description={problem?.message}
              control={
                binding === null ? (
                  <span className="min-w-0 text-muted-foreground font-mono text-xs leading-4 wrap-anywhere text-end">
                    unbound
                  </span>
                ) : (
                  <Kbd>{binding}</Kbd>
                )
              }
            />
          );
        })}
      </SettingsCard>
    </>
  );
}
