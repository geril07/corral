import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import { createRoot } from "react-dom/client";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { ToastProvider } from "../../common/ui/index.ts";
// oxlint-disable-next-line eslint/no-restricted-imports -- Exercise the workspace owner in both pages.
import { useChatDrafts } from "../shell/use-chat-drafts.ts";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { terminalRecovery } from "./terminal-chat-recovery.ts";
import { TerminalChatView } from "./terminal-chat-view.tsx";

export function mountTwoPageFixture(element: HTMLElement, beforeReserve?: () => void) {
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 0,
    state: { ...IDLE_CHAT, terminalBinding: "A", externalInputRequired: false },
    items: [],
    hasOlder: false,
    oldestSeq: null,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  let count = 0;
  let payload: string | undefined;
  let resolve: () => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const chat = { subscribe: state.subscribe, getSnapshot: state.getSnapshot, close: () => {} };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This fixture supplies the methods the view calls.
  const client = {
    openTerminalChat: () => chat,
    connection: {
      api: {
        terminalChat: {
          send: (input: { text: string }) => {
            count++;
            payload = input.text;
            return new Promise<void>((done, fail) => {
              resolve = done;
              reject = fail;
            });
          },
        },
      },
    },
  } as unknown as CorralClient;
  const memory = chatTranscriptStore();
  const actions = {
    add: (...args: Parameters<typeof terminalRecovery.addAttempt>) => {
      beforeReserve?.();
      return terminalRecovery.addAttempt(...args);
    },
    update: (...args: Parameters<typeof terminalRecovery.updateAttempt>) =>
      terminalRecovery.updateAttempt(...args),
    remove: (id: string) => terminalRecovery.remove(id),
  };
  function Fixture() {
    const draft = useChatDrafts();
    return (
      <ToastProvider>
        <TerminalChatView
          client={client}
          session={{
            id: "two-pages",
            taskId: "task",
            launchCwd: "/",
            kind: "opencode",
            view: "terminal",
            agentSessionId: null,
            terminalId: null,
            state: "running",
            status: null,
            label: null,
            launch: null,
            launchError: null,
            createdAt: 1,
          }}
          draft={draft}
          memory={memory}
          autoFocus={false}
          submissionActions={actions}
          files={{
            resolve: async () => [],
            read: async () => {
              throw new Error("unused");
            },
            open: async () => {},
          }}
        />
      </ToastProvider>
    );
  }
  const root = createRoot(element);
  root.render(<Fixture />);
  return {
    calls: () => count,
    text: () => payload,
    resolve: () => resolve(),
    reject: (error: unknown) => reject(error),
    setBinding: (binding: string | null) =>
      state.set({
        ...state.getSnapshot(),
        state: { ...state.getSnapshot().state, terminalBinding: binding },
      }),
    close: () => root.unmount(),
  };
}
