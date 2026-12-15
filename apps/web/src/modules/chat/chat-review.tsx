import type {
  ChatAttachmentRef,
  ChatItem,
  ChatSessionState,
  ChatSubagentDescriptor,
  ChatSwitchTarget,
} from "@corral/protocol/chat";
import type { ChatStore } from "@corral/client/chat-store";
import type { ChatFailure, ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ConnectionState } from "@corral/client/connection-state";
import type { Session } from "@corral/protocol/rpc";
import { useEffect, useMemo, useState } from "react";
import { Button, IconButton } from "../../common/ui/index.ts";
import { ConnectionBanner } from "../connection/index.ts";
import { StoppedSession } from "../sessions/index.ts";
import { BackgroundActivity } from "./chat-background-activity.tsx";
import type { ChatAttachmentApi, PendingAttachment } from "./chat-attachments.tsx";
import { ChatRewindDialog } from "./chat-rewind-dialog.tsx";
import { ChatSubagentView } from "./chat-subagents.tsx";
import { StoppedChatNotice } from "./chat-stopped-notice.tsx";
import { pendingFiles } from "./pending-attachments.ts";
import { ChatView } from "./chat-view.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";

/**
 * A development-only host for chat rows the seeded .dev/ data does not reach: a live reasoning row,
 * a running command, a folded turn with a diff, a failed call and a pending request. The fixtures
 * are rendered through the same `ChatView` as production and never enter the app's chat store.
 */

const REVIEW_FILES: ChatFiles = {
  resolve: async (paths) =>
    paths.flatMap((requested) => {
      const path = requested.replace(/^\.\//, "");
      if (!["src", "src/upload.ts", "src/upload.test.ts", "README.md"].includes(path)) return [];
      return [
        {
          status: "ok" as const,
          target: {
            requested,
            path,
            name: path.split("/").pop() ?? path,
            kind: path === "src" ? ("directory" as const) : ("file" as const),
            size: 0,
            media: null,
            mime: null,
            previewable: false,
          },
        },
      ];
    }),
  read: async () => {
    throw new Error("the review host reads no files");
  },
  open: async () => undefined,
};

/** The fixtures' turn started this long ago, so a live or settled row reads at once. */
const STARTED_AT = Date.now() - 12_000;
const ENDED_AT = STARTED_AT + 10_000;

const BASE_STATE: ChatSessionState = {
  turn: "working",
  turnStartedAt: STARTED_AT,
  turnEndedAt: null,
  steering: [],
  followUp: [],
  model: { provider: "anthropic", id: "claude-sonnet-4-5", name: "Sonnet 4.5" },
  models: [{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Sonnet 4.5" }],
  reasoning: "high",
  reasoningLevels: ["low", "medium", "high"],
  selectionIssue: null,
  context: null,
};

const PROMPT_TEXT =
  "The upload retries forever. Find out why, then fix it without changing the request body.";

const PROMPT: ChatItem = {
  kind: "user-message",
  id: "u1",
  text: PROMPT_TEXT,
};

const PENDING_FIRST_TURN_SESSION: Session = {
  id: "pending-session",
  taskId: "pending-task",
  launchCwd: "/home/dev/orbit",
  kind: "claude",
  agentSessionId: null,
  terminalId: null,
  state: "stopped",
  status: null,
  label: null,
  launch: null,
  launchError: null,
  pendingFirstTurn: {
    text: PROMPT_TEXT,
    attachmentIds: ["file-1"],
    target: {
      kind: "claude",
      profileId: null,
      profileRevision: null,
      model: { provider: "anthropic", id: "claude-sonnet-4-5" },
      level: "high",
    },
    error: "The agent could not start: the provider is unavailable.",
  },
  createdAt: STARTED_AT,
};

const STOPPED_SESSION: Session = {
  ...PENDING_FIRST_TURN_SESSION,
  id: "stopped-session",
  pendingFirstTurn: null,
};

const LAUNCH_ERROR_SESSION: Session = {
  ...STOPPED_SESSION,
  id: "launch-error-session",
  launchError: "The agent executable was not found.",
};

const UNRESUMABLE_SESSION: Session = {
  ...STOPPED_SESSION,
  id: "unresumable-session",
  kind: "codex",
  state: "unresumable",
};

const reviewImage = (label: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" rx="12" fill="darkslategray"/><rect x="16" y="96" width="88" height="48" rx="6" fill="slategray"/><rect x="120" y="76" width="88" height="68" rx="6" fill="lightslategray"/><rect x="224" y="52" width="80" height="92" rx="6" fill="lightsteelblue"/><text x="16" y="32" fill="lightgray" font-family="sans-serif" font-size="13">${label}</text></svg>`,
  )}`;

const REVIEW_ATTACHMENTS: ChatAttachmentApi = {
  upload: async (file, options) => {
    for (const fraction of [0.15, 0.35, 0.6, 0.85]) {
      await new Promise((resolve) => setTimeout(resolve, 140));
      if (options?.signal?.aborted === true) throw new Error("upload aborted");
      options?.onProgress?.(fraction);
    }
    await new Promise((resolve) => setTimeout(resolve, 140));
    return {
      id: crypto.randomUUID(),
      mimeType: file.type || "application/octet-stream",
      filename: file.name,
      byteSize: file.size,
    };
  },
  preview: async (attachment) => reviewImage(attachment.filename ?? "attachment"),
};

const IMAGE_ATTACHMENT: ChatAttachmentRef = {
  id: "att-image",
  mimeType: "image/png",
  filename: "upload-401.png",
  byteSize: 48_213,
};

const FILE_ATTACHMENT: ChatAttachmentRef = {
  id: "att-test",
  mimeType: "text/plain",
  filename: "upload.test.ts",
  byteSize: 2_048,
};

function reviewPendingAttachments(): PendingAttachment[] {
  return [
    {
      localId: "pending-image",
      fileName: "upload-401.png",
      mimeType: "image/png",
      previewUrl: reviewImage("upload-401.png"),
      status: "ready",
      attachment: IMAGE_ATTACHMENT,
    },
    {
      localId: "pending-ready",
      fileName: "src/upload.ts",
      mimeType: "text/plain",
      status: "ready",
      attachment: {
        id: "att-upload-src",
        mimeType: "text/plain",
        filename: "src/upload.ts",
        byteSize: 1_240,
      },
    },
    {
      localId: "pending-failed-retry",
      fileName: "upload.test.ts",
      mimeType: "text/plain",
      status: "failed",
      sourceFile: new File(["describe('upload', () => {});\n"], "upload.test.ts", {
        type: "text/plain",
      }),
      error: {
        title: "Upload failed",
        description: "Could not upload upload.test.ts.",
        details: "TypeError: NetworkError when attempting to fetch resource.",
        code: "NETWORK_ERROR",
        retryable: true,
      },
    },
    {
      localId: "pending-failed-replace",
      fileName: "recording.bin",
      mimeType: "application/octet-stream",
      status: "failed",
      error: {
        title: "Upload failed",
        description: "Could not upload recording.bin.",
        details: "TypeError: NetworkError when attempting to fetch resource.",
        code: "NETWORK_ERROR",
        retryable: true,
      },
    },
    {
      localId: "pending-failed-image",
      fileName: "trace.png",
      mimeType: "image/png",
      previewUrl: reviewImage("trace.png"),
      sourceFile: new File(["x"], "trace.png", { type: "image/png" }),
      status: "failed",
      error: {
        title: "Upload failed",
        description: "Could not upload trace.png.",
        details: "TypeError: NetworkError when attempting to fetch resource.",
        code: "NETWORK_ERROR",
        retryable: true,
      },
    },
  ];
}

function reviewPendingUploads(): PendingAttachment[] {
  return [
    {
      localId: "pending-uploading-image",
      fileName: "upload-401.png",
      mimeType: "image/png",
      previewUrl: reviewImage("upload-401.png"),
      status: "pending",
      progress: 0.4,
    },
    {
      localId: "pending-uploading",
      fileName: "trace.har",
      mimeType: "application/octet-stream",
      status: "pending",
      progress: 0.7,
    },
  ];
}

const REASONING =
  "The retry loop re-sends a FormData whose body the first fetch already consumed. Either rebuild the body per attempt or clone it before the first send.";

const REASONING_DONE: ChatItem = {
  kind: "reasoning",
  id: "r1",
  text: REASONING,
  streaming: false,
};

const REASONING_LIVE: ChatItem = {
  kind: "reasoning",
  id: "r1",
  text: `${REASONING} The second attempt fails before the server sees it…`,
  streaming: true,
};

const READ: ChatItem = {
  kind: "tool-call",
  id: "t-read",
  name: "read",
  arguments: '{"path":"src/upload.ts"}',
  status: "done",
  output:
    "export async function upload(file: File): Promise<void> {\n  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {\n    const response = await fetch('/api/upload', { method: 'POST', body: file });\n    if (response.ok) return;\n  }\n  throw new Error('upload failed');\n}",
  diff: null,
};

const RUN: ChatItem = {
  kind: "tool-call",
  id: "t-run",
  name: "bash",
  arguments: '{"command":"pnpm vitest run src/upload.test.ts"}',
  status: "done",
  output:
    " RUN  v5.0.5 /home/dev/orbit\n\n ✓ src/upload.test.ts > uploads a file\n ✗ src/upload.test.ts > keeps the body after a 401\n   → TypeError: Body has already been consumed\n\n Tests  1 failed | 1 passed (2)",
  diff: null,
};

const RUNNING: ChatItem = {
  ...RUN,
  status: "running",
  output: " RUN  v5.0.5 /home/dev/orbit\n\n ✓ src/upload.test.ts > uploads a file",
};

const FAILED: ChatItem = {
  ...RUN,
  status: "error",
  output:
    " RUN  v5.0.5 /home/dev/orbit\n\n ✗ src/upload.test.ts > keeps the body after a 401\n   → TypeError: Body has already been consumed\n\n ELIFECYCLE  Command failed with exit code 1.",
};

const LONG_COMMAND =
  "pnpm vitest run src/upload.test.ts src/retry.test.ts --coverage --reporter=verbose --testTimeout=10000";

const LONG_RUN: ChatItem = {
  ...RUN,
  id: "t-long",
  arguments: JSON.stringify({ command: LONG_COMMAND }),
};

const PATCH = [
  "--- src/upload.ts",
  "+++ src/upload.ts",
  "@@ -1,3 +1,5 @@",
  "-export async function upload(file: File): Promise<void> {",
  "-  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {",
  "+export async function upload(source: Blob): Promise<void> {",
  "+  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {",
  "+    const file = new FormData();",
  "+    file.set('upload', source);",
  "     const response = await fetch('/api/upload', { method: 'POST', body: file });",
].join("\n");

const EDIT: ChatItem = {
  kind: "tool-call",
  id: "t-edit",
  name: "edit",
  arguments: '{"path":"src/upload.ts"}',
  status: "done",
  output: null,
  diff: { path: "src/upload.ts", text: PATCH },
};

/**
 * A patch that touched two files: the contract carries one `path` slot, so a driver sends `null`
 * and the patch names both files itself.
 */
const MULTI_PATCH = [
  PATCH,
  "--- src/retry.ts",
  "+++ src/retry.ts",
  "@@ -1,2 +1,3 @@",
  " const RETRIES = 3;",
  "+const BACKOFF_MS = 250;",
  " export function retryDelay(attempt: number): number {",
].join("\n");

/** A patch whose result named no file: the contract's one path slot stayed empty. */
const MULTI_EDIT: ChatItem = {
  ...EDIT,
  id: "t-nameless",
  name: "apply_patch",
  arguments: '{"edits":[{"path":"src/upload.ts"},{"path":"src/retry.ts"}]}',
  diff: { path: null, text: MULTI_PATCH },
};

/** A whole-file write: no patch to render, so its card is the path and the text it put there. */
const WRITE: ChatItem = {
  kind: "tool-call",
  id: "t-write",
  name: "Write",
  arguments: JSON.stringify({
    file_path: "src/retry.ts",
    content:
      "const RETRIES = 3;\n\nexport async function withRetry<T>(run: () => Promise<T>): Promise<T> {\n  let last: unknown;\n  for (let attempt = 1; attempt <= RETRIES; attempt += 1) {\n    try {\n      return await run();\n    } catch (error) {\n      last = error;\n    }\n  }\n  throw last;\n}\n",
  }),
  status: "done",
  output: null,
  diff: null,
};

const ANSWER: ChatItem = {
  kind: "assistant-message",
  id: "a1",
  text: "Upload now builds a fresh `FormData` for every attempt. The new case covers the 401 path, and the body is no longer re-sent after it was consumed.",
  streaming: false,
};

const ANSWER_LIVE: ChatItem = {
  ...ANSWER,
  text: "Upload now builds a fresh `FormData` for every attempt.",
  streaming: true,
};

/** Enough finished turns for the virtualized list to scroll: what a real session looks like. */
function longTranscript(): ChatItem[] {
  return Array.from({ length: 14 }, (_, index): ChatItem[] => {
    const turn = index + 1;
    return [
      {
        kind: "user-message",
        id: `u-${turn}`,
        text: `Attempt ${turn}: the upload still fails on the 401 path.`,
      },
      { kind: "reasoning", id: `r-${turn}`, text: REASONING, streaming: false },
      {
        kind: "tool-call",
        id: `run-${turn}`,
        name: "bash",
        arguments: '{"command":"pnpm vitest run src/upload.test.ts"}',
        status: "done",
        output: ` RUN  v5.0.5 /home/dev/orbit\n\n ✓ src/upload.test.ts > uploads a file (attempt ${turn})`,
        diff: null,
      },
      {
        kind: "assistant-message",
        id: `a-${turn}`,
        text: `Attempt ${turn} still reuses the consumed body. The fix rebuilds the \`FormData\` per attempt.`,
        streaming: false,
      },
    ];
  }).flat();
}

/** Enough finished calls in one open group that the group is taller than the pane: the scroll case. */
function longGroup(): ChatItem[] {
  return Array.from({ length: 16 }, (_, index): ChatItem => {
    const run = index + 1;
    return {
      kind: "tool-call",
      id: `g-run-${run}`,
      name: "bash",
      arguments: JSON.stringify({ command: `pnpm vitest run src/case-${run}.test.ts` }),
      status: "done",
      output: [
        ` RUN  v5.0.5 /home/dev/orbit`,
        "",
        ...Array.from(
          { length: 6 },
          (value, line) => ` ✓ src/case-${run}.test.ts > case ${line + 1} passes`,
        ),
        "",
        ` Tests  ${6 + run} passed (${6 + run})`,
      ].join("\n"),
      diff: null,
    };
  });
}

/** Calls with text between them, so each is its own row: the lone-call scroll case. */
function longCalls(): ChatItem[] {
  return Array.from({ length: 3 }, (_, index): ChatItem[] => {
    const run = index + 1;
    return [
      {
        kind: "tool-call",
        id: `solo-${run}`,
        name: "bash",
        arguments: JSON.stringify({ command: `pnpm vitest run src/case-${run}.test.ts` }),
        status: "done",
        output: [
          ` RUN  v5.0.5 /home/dev/orbit`,
          "",
          ...Array.from(
            { length: 10 },
            (value, line) => ` ✓ src/case-${run}.test.ts > case ${line + 1} passes`,
          ),
          "",
          ` Tests  ${10 + run} passed (${10 + run})`,
        ].join("\n"),
        diff: null,
      },
      {
        kind: "assistant-message",
        id: `solo-a-${run}`,
        text: `Case ${run} passes; moving on to the next one.`,
        streaming: false,
      },
    ];
  }).flat();
}

const REQUEST: ChatItem = {
  kind: "user-request",
  id: "q1",
  request: "select",
  title: "Which suite should I run next?",
  body: "The upload case passes. The other suites may still exercise the old body.",
  options: [
    { value: "all", label: "The whole suite", description: "Takes about two minutes" },
    { value: "upload", label: "Only the upload tests" },
  ],
  placeholder: null,
  prefill: null,
  expiresAt: null,
  status: "pending",
};
const CONFIRM_REQUEST: ChatItem = {
  kind: "user-request",
  id: "q-confirm",
  request: "confirm",
  title: "Run the full upload suite?",
  body: "This runs pnpm vitest for the upload and retry tests.",
  options: [
    { value: "run", label: "Run tests" },
    { value: "cancel", label: "Cancel" },
  ],
  placeholder: null,
  prefill: null,
  expiresAt: null,
  status: "pending",
};

const INPUT_REQUEST: ChatItem = {
  kind: "user-request",
  id: "q-input",
  request: "input",
  title: "Environment variable name",
  body: "Where should retries read the delay?",
  options: [],
  placeholder: "UPLOAD_RETRY_DELAY_MS",
  prefill: null,
  expiresAt: null,
  status: "pending",
};

const EDITOR_REQUEST: ChatItem = {
  kind: "user-request",
  id: "q-editor",
  request: "editor",
  title: "Write the commit message",
  body: null,
  options: [],
  placeholder: null,
  prefill: "Fix upload retry body reuse\n\nRebuild FormData per attempt.",
  expiresAt: null,
  status: "pending",
};

const PERMISSION_REQUEST: ChatItem = {
  kind: "user-request",
  id: "q-permission",
  request: "select",
  category: "permission",
  target: "pnpm vitest run src/upload.test.ts",
  scope: "This session",
  title: "Allow running the upload tests?",
  body: "The agent wants to run the test command in the workspace.",
  options: [
    { value: "allow", label: "Allow once", role: "primary" },
    { value: "always", label: "Allow for this session", role: "session" },
    { value: "deny", label: "Deny", role: "destructive" },
    { value: "other", label: "Tell the agent what to do instead", role: "secondary" },
  ],
  placeholder: null,
  prefill: null,
  expiresAt: null,
  status: "pending",
};

const ANSWERED_REQUEST: ChatItem = {
  ...REQUEST,
  id: "q-answered",
  status: "answered",
  answer: "all",
};

const DISMISSED_REQUEST: ChatItem = {
  ...INPUT_REQUEST,
  id: "q-dismissed",
  status: "dismissed",
  answer: null,
};

const EXPIRED_REQUEST: ChatItem = {
  ...PERMISSION_REQUEST,
  id: "q-expired",
  status: "expired",
};

interface Fixture {
  readonly agentId?: string;
  readonly command?: string | null;
  readonly connection?: ConnectionState;
  readonly id: string;
  readonly label: string;
  readonly note?: string;
  readonly state: ChatSessionState;
  readonly items: readonly ChatItem[];
  /** Folds the host opens on mount, so the interesting body is visible at once. */
  readonly expanded: readonly string[];
  readonly subagents?: ChatSubagentDescriptor[];
  readonly draft?: string;
  /** A launch that failed before its first turn dispatched; Retry first message resends it. */
  readonly firstTurn?: boolean;
  /** Why a live watch stopped. The view keeps its loaded history and offers a retry. */
  readonly failure?: ChatFailure | null;
  readonly hasOlder?: boolean;
  readonly olderFailure?: ChatFailure | null;
  readonly pendingAttachments?: readonly PendingAttachment[];
  readonly respondFailure?: string;
  readonly reveal?: { itemId: string; seq: number; query?: string; nonce: number };
  readonly rewind?: { message: string; fail?: string };
  readonly stopped?: "history" | "launch-error";
  readonly subagentTab?: ChatSubagentDescriptor;
  readonly unresumable?: boolean;
}

const SETTLED: ChatSessionState = { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT };
const IDLE_STATE: ChatSessionState = {
  ...BASE_STATE,
  turn: "idle",
  turnStartedAt: null,
  turnEndedAt: null,
};
const SWITCH_TARGET: ChatSwitchTarget = {
  kind: "claude",
  profileId: null,
  profileRevision: null,
  model: { provider: "anthropic", id: "claude-sonnet-4-5" },
  level: "high",
};
const AGENTS: ChatSubagentDescriptor[] = (
  [
    {
      title: "Check retry behavior",
      status: "completed",
      resultPreview: "The second request reuses a consumed body.",
    },
    {
      title: "Run the upload suite",
      status: "failed",
      resultPreview: "The upload test timed out.",
    },
    { title: "Review the patch", status: "running", resultPreview: null },
  ] as const
).map((agent, index) => ({
  ...agent,
  id: `agent-${index}`,
  parentSubagentId: null,
  origin: "corral_managed",
  kind: "claude",
  runId: null,
  toolCallId: null,
  subtitle: "src/upload.ts",
  model: "Sonnet 4.5",
  createdAt: STARTED_AT + index,
  updatedAt: ENDED_AT,
  startedAt: STARTED_AT + index,
  endedAt: agent.status === "running" ? null : ENDED_AT,
}));
const QUEUE: ChatSessionState["queue"] = [
  { id: "q2", text: "Run the upload tests.", revision: 1, selection: null, status: "queued" },
  { id: "q3", text: "Update README.md.", revision: 1, selection: null, status: "queued" },
];
const INTERRUPTED: ChatItem = {
  kind: "notice",
  id: "stop",
  text: "Run interrupted: Stopped by user",
};
const HISTORY: ChatItem[] = [
  PROMPT,
  ANSWER,
  { kind: "user-message", id: "u2", text: "How did you verify that?" },
  { ...ANSWER, id: "a2", text: "The upload test now checks the body on both attempts." },
];

const JOB_STARTED = Date.now() - 29 * 60_000 - 11_000;
const REVIEW_AGENT: ChatSubagentDescriptor = {
  id: "review",
  origin: "corral_managed",
  kind: "claude",
  parentSubagentId: null,
  runId: null,
  toolCallId: null,
  title: "Implement sticky model and thinking preferences",
  subtitle: null,
  model: "Sonnet 4.5",
  status: "running",
  stoppable: true,
  startedAt: JOB_STARTED,
  createdAt: JOB_STARTED,
  updatedAt: JOB_STARTED,
};
const WAITING_AGENT: ChatSubagentDescriptor = {
  ...REVIEW_AGENT,
  id: "tests",
  title: "Run the upload suite",
  status: "waiting",
  pendingRequestCount: 1,
};
const SUBAGENT_VIEW: ChatSubagentDescriptor = {
  ...REVIEW_AGENT,
  id: "subagent-view",
  title: "Inspect the retry loop",
  subtitle: "src/upload.ts",
  status: "running",
  stoppable: true,
  branch: "fix/upload-retry",
  cwd: "/home/dev/orbit/.worktrees/upload-retry",
};

const READONLY_SUBAGENT: ChatSubagentDescriptor = {
  ...SUBAGENT_VIEW,
  id: "subagent-readonly",
  title: "Run upload suite",
  origin: "provider_native",
  status: "completed",
  stoppable: false,
  endedAt: ENDED_AT,
};

const FIXTURES: readonly Fixture[] = [
  {
    id: "background-command",
    label: "Running",
    state: SETTLED,
    expanded: [],
    command: "pnpm dev --fake-agents",
    items: [
      { ...PROMPT, text: "Start the dev server." },
      { ...ANSWER, text: "The new UI is still fixture-backed. Try it out." },
    ],
  },
  {
    id: "background-agent",
    label: "Waiting",
    state: {
      ...SETTLED,
      waitingOnSubagents: { startedAt: JOB_STARTED, subagentIds: [REVIEW_AGENT.id] },
    },
    expanded: [],
    items: [
      { ...PROMPT, text: "Delegate the model preferences work." },
      { ...ANSWER, text: REVIEW_AGENT.title ?? "" },
    ],
    subagents: [REVIEW_AGENT],
  },
  {
    id: "background-group",
    label: "Multiple agents",
    expanded: [],
    state: {
      ...SETTLED,
      waitingOnSubagents: {
        startedAt: JOB_STARTED,
        subagentIds: [REVIEW_AGENT.id, WAITING_AGENT.id],
      },
    },
    items: [PROMPT, ANSWER],
    subagents: [REVIEW_AGENT, WAITING_AGENT],
  },
  {
    id: "links",
    label: "Links",
    state: SETTLED,
    expanded: [],
    items: [
      PROMPT,
      {
        ...ANSWER,
        text: `The retry loop lives in [upload.ts:42](src/upload.ts:42).

- Source: [src](./src)
- Regression test: [upload.test.ts](src/upload.test.ts)
- Docs: [README.md](README.md) and [FormData](https://developer.mozilla.org/en-US/docs/Web/API/FormData)

Bare path: src/upload.ts. Missing file: \`src/missing.ts\`.`,
      },
    ],
  },
  {
    id: "markdown",
    label: "Markdown",
    state: SETTLED,
    expanded: [],
    items: [
      PROMPT,
      {
        ...ANSWER,
        text: `### Verification

| Request | Before | After |
| --- | ---: | ---: |
| Initial | 401 | 401 |
| Retry | 400 | **200** |

- [x] Reproduce the failure
- [ ] Run the full suite
  - Include the \`FormData\` regression

> Rebuild the body before each retry.

\`\`\`diff
- return send(body)
+ return send(makeBody(file))
\`\`\``,
      },
    ],
  },
  {
    id: "context",
    label: "Context & model",
    state: SETTLED,
    expanded: [],
    items: [
      PROMPT,
      ANSWER,
      { kind: "notice", id: "compact", text: "Context compaction" },
      { kind: "notice", id: "model", text: "Sonnet 4.5 → Opus 4.5" },
      ...HISTORY.slice(2),
    ],
  },
  {
    id: "handoff",
    label: "Provider handoff",
    state: SETTLED,
    expanded: [],
    items: [
      PROMPT,
      ANSWER,
      {
        kind: "provider-switch",
        id: "switch",
        fromKind: "opencode",
        fromModel: { provider: "openai", id: "gpt-6.3-astra" },
        toKind: "claude",
        toModel: BASE_STATE.model,
        handoff: { includedItems: 18, omittedItems: 3, truncated: true, charCount: 4240 },
      },
      ...HISTORY.slice(2),
    ],
  },
  {
    id: "interrupted",
    label: "Interrupted",
    state: { ...SETTLED, turn: "aborted" },
    expanded: [],
    items: [PROMPT, { ...ANSWER_LIVE, streaming: false }, INTERRUPTED],
  },
  {
    id: "retry",
    label: "Retry notice",
    state: SETTLED,
    expanded: [],
    items: [PROMPT, { kind: "notice", id: "retry", text: "Rate limit: Retry 2/3" }, ANSWER],
  },
  {
    id: "switch-failed",
    label: "Switch failed",
    note: "Provider handoff failed: the divider shows the error and a Retry switch button.",
    state: SETTLED,
    expanded: [],
    items: [
      PROMPT,
      ANSWER,
      {
        kind: "provider-switch",
        id: "switch-failed",
        fromKind: "opencode",
        fromModel: { provider: "openai", id: "gpt-6.3-astra" },
        toKind: "claude",
        toModel: BASE_STATE.model,
        handoff: { includedItems: 18, omittedItems: 3, truncated: true, charCount: 4240 },
        status: "failed",
        error: "Claude could not start: the provider handshake timed out.",
      },
      ...HISTORY.slice(2),
    ],
  },
  {
    id: "switch-undelivered",
    label: "Switch not sent",
    state: {
      ...SETTLED,
      queue: [
        {
          id: "q-switch",
          text: "Continue on Claude Sonnet 4.5",
          revision: 1,
          selection: null,
          status: "undelivered",
          switchTarget: SWITCH_TARGET,
        },
      ],
    },
    expanded: [],
    items: [PROMPT, ANSWER],
  },
  {
    id: "first-turn",
    label: "First turn",
    state: IDLE_STATE,
    expanded: [],
    firstTurn: true,
    items: [],
  },
  {
    id: "agent-error",
    label: "Agent error",
    state: { ...SETTLED, turn: "error" },
    expanded: [],
    items: [
      PROMPT,
      { ...ANSWER_LIVE, streaming: false },
      {
        kind: "error",
        id: "agent-error",
        text: "Provider error: the request failed after 3 retries.",
      },
    ],
  },
  {
    id: "read-failed",
    label: "Read failed",
    state: SETTLED,
    expanded: [],
    failure: { code: "ERROR", message: "Chat stream closed" },
    items: [PROMPT, ANSWER],
  },
  {
    id: "agents",
    label: "Subagents",
    state: BASE_STATE,
    expanded: [],
    subagents: AGENTS,
    items: [PROMPT, READ],
  },
  {
    id: "agent-results",
    label: "Subagent results",
    state: SETTLED,
    expanded: [],
    subagents: AGENTS.filter((agent) => agent.status !== "running"),
    items: [
      { ...PROMPT, turn: { startedAt: STARTED_AT, endedAt: ENDED_AT } },
      READ,
      ...AGENTS.flatMap<ChatItem>((agent) =>
        agent.status !== "completed" && agent.status !== "failed"
          ? []
          : [
              {
                kind: "subagent-result",
                id: `result-${agent.id}`,
                subagentId: agent.id,
                origin: agent.origin,
                agentKind: agent.kind,
                title: agent.title,
                model: agent.model ?? null,
                status: agent.status,
                endedAt: ENDED_AT,
                resultPreview: agent.resultPreview ?? null,
              },
            ],
      ),
    ],
  },
  { id: "send", label: "Send", state: SETTLED, items: [PROMPT, ANSWER], expanded: [] },
  {
    id: "steer",
    label: "Steer / Stop",
    state: BASE_STATE,
    items: [PROMPT, READ],
    expanded: [],
    draft: "Use the existing helper.",
  },
  {
    id: "pending-steer",
    label: "Queue → Steer",
    state: {
      ...BASE_STATE,
      queue: [
        {
          id: "pending",
          text: "Use the existing helper.",
          selection: null,
          revision: 1,
          status: "queued",
        },
      ],
    },
    items: [PROMPT, READ],
    expanded: [],
  },
  {
    id: "queue",
    label: "Queue",
    state: { ...BASE_STATE, queue: QUEUE },
    items: [PROMPT, READ],
    expanded: [],
  },
  {
    id: "delivery",
    label: "Undelivered",
    state: { ...SETTLED, queue: QUEUE.map((entry) => ({ ...entry, status: "undelivered" })) },
    items: [PROMPT, ANSWER],
    expanded: [],
  },
  { id: "history", label: "Fork / Edit from here", state: SETTLED, items: HISTORY, expanded: [] },
  {
    id: "thinking",
    label: "Thinking",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, REASONING_LIVE],
    expanded: ["turn:u1"],
  },
  {
    id: "running",
    label: "Running a command",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, REASONING_DONE, RUNNING, ANSWER_LIVE],
    expanded: ["turn:u1", "t-run"],
  },
  {
    id: "finished",
    label: "Finished turn",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: [PROMPT, REASONING_DONE, READ, RUN, EDIT, ANSWER],
    expanded: ["turn:u1", "t-read", "t-edit"],
  },
  {
    id: "write",
    label: "Wrote a file",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: [PROMPT, WRITE, ANSWER],
    expanded: ["turn:u1", "t-write"],
  },
  {
    id: "single-file",
    label: "Single file",
    state: SETTLED,
    items: [PROMPT, EDIT, ANSWER],
    expanded: ["turn:u1", EDIT.id],
  },
  {
    id: "several-files",
    label: "Several files",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: [PROMPT, MULTI_EDIT, ANSWER],
    expanded: ["turn:u1", "t-nameless"],
  },
  {
    id: "long-command",
    label: "Long command",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: [PROMPT, LONG_RUN],
    expanded: ["turn:u1", "t-long"],
  },
  {
    id: "failed",
    label: "Failed call",
    state: SETTLED,
    items: [
      PROMPT,
      FAILED,
      {
        ...ANSWER,
        text: "The second attempt fails because the request body has already been consumed.",
      },
    ],
    expanded: ["turn:u1", FAILED.id],
  },
  {
    id: "long-call",
    label: "Long call",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: [PROMPT, ...longCalls(), ANSWER],
    expanded: ["turn:u1", "solo-1", "solo-2", "solo-3"],
  },
  {
    id: "long-group",
    label: "Long group",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: [PROMPT, ...longGroup(), ANSWER],
    expanded: ["turn:u1", "g-run-1", "g-run-3", "g-run-4"],
  },
  {
    id: "long-transcript",
    label: "Long transcript",
    state: { ...BASE_STATE, turn: "settled", turnEndedAt: ENDED_AT },
    items: longTranscript(),
    expanded: [],
  },
  {
    id: "request",
    label: "Waiting on you",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, REQUEST],
    expanded: [],
  },
  {
    id: "request-confirm",
    label: "Confirm",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, CONFIRM_REQUEST],
    expanded: [],
  },
  {
    id: "request-input",
    label: "Input",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, INPUT_REQUEST],
    expanded: [],
  },
  {
    id: "request-editor",
    label: "Editor",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, EDITOR_REQUEST],
    expanded: [],
  },
  {
    id: "request-permission",
    label: "Permission",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, PERMISSION_REQUEST],
    expanded: [],
  },
  {
    id: "request-multiple",
    label: "Multiple",
    note: "Two pending requests; the compact pager switches between them without taking a row of its own.",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, CONFIRM_REQUEST, INPUT_REQUEST],
    expanded: [],
  },
  {
    id: "request-outcomes",
    label: "Outcomes",
    note: "Answered, dismissed and expired requests stay inside the work fold as read-only outcome rows.",
    state: SETTLED,
    items: [PROMPT, ANSWERED_REQUEST, DISMISSED_REQUEST, EXPIRED_REQUEST, ANSWER],
    expanded: ["turn:u1"],
  },
  {
    id: "request-error",
    label: "Request error",
    state: { ...BASE_STATE, turn: "working" },
    items: [PROMPT, READ, REQUEST],
    expanded: [],
    respondFailure: "Request no longer open",
  },
  {
    id: "attachments",
    label: "Message files",
    note: "Sent message attachments as compact chips: image thumbnail and file icon in one row.",
    state: SETTLED,
    items: [
      { ...PROMPT, attachments: [IMAGE_ATTACHMENT, FILE_ATTACHMENT] },
      {
        ...ANSWER,
        text: "Attached the failing response screenshot and the upload test.",
      },
    ],
    expanded: [],
  },
  {
    id: "composer-attachments",
    label: "Composer files",
    note: "T3 layout: image tiles in a media row, files as plain rows below; failed files retry in place.",
    state: SETTLED,
    items: [PROMPT, ANSWER],
    expanded: [],
    draft: "Fix the upload test too.",
    pendingAttachments: reviewPendingAttachments(),
  },
  {
    id: "attachments-uploading",
    label: "Uploading",
    note: "Pending uploads: the image tile and file row show upload progress, like T3.",
    state: SETTLED,
    items: [PROMPT, ANSWER],
    expanded: [],
    draft: "Check this HAR.",
    pendingAttachments: reviewPendingUploads(),
  },
  {
    id: "blocked-send",
    label: "Send blocked",
    state: {
      ...IDLE_STATE,
      queue: [{ id: "q1", text: "Check deployment", status: "boundary-unknown", selection: null }],
      sendBlocked: {
        reason: "boundary-unknown",
        message: "Turn outcome unknown; sending is paused until confirmed.",
        queueId: "q1",
        itemId: "chat:queue:q1",
      },
    },
    items: [
      PROMPT,
      { kind: "error", id: "chat:queue:q1", text: "Turn outcome unknown after disconnect." },
    ],
    expanded: [],
    draft: "Follow-up",
  },
  {
    id: "delivery-uncertain",
    label: "Delivery uncertain",
    state: {
      ...BASE_STATE,
      sendBlocked: {
        reason: "delivery-uncertain",
        message: "The message may not have reached the agent. Stop the session to recover.",
      },
    },
    items: [PROMPT, READ],
    expanded: ["turn:u1"],
    draft: "",
  },
  {
    id: "unknown-idle",
    label: "Unknown idle",
    state: {
      ...IDLE_STATE,
      queue: [{ id: "q1", text: "Check deployment", status: "accepted-idle", selection: null }],
    },
    items: [
      PROMPT,
      {
        kind: "error",
        id: "chat:queue:q1",
        text: "The previous turn ended with an unknown outcome.",
      },
    ],
    expanded: [],
  },
  {
    id: "stopped-history",
    label: "Stopped (no banner)",
    note: "Stopped session with loaded history. No banner is expected: the composer resumes the session on the next message.",
    state: SETTLED,
    stopped: "history",
    items: [PROMPT, ANSWER],
    expanded: [],
  },
  {
    id: "launch-error",
    label: "Launch failed",
    state: SETTLED,
    stopped: "launch-error",
    items: [PROMPT, ANSWER],
    expanded: [],
  },
  {
    id: "unresumable",
    label: "Unresumable",
    state: IDLE_STATE,
    unresumable: true,
    items: [],
    expanded: [],
  },
  {
    id: "subagent-tab",
    label: "Subagent chat",
    note: "Child chat opened from a subagent row: its own transcript and composer.",
    state: BASE_STATE,
    items: [PROMPT, READ],
    expanded: [],
    subagentTab: SUBAGENT_VIEW,
  },
  {
    id: "subagent-readonly",
    label: "Read-only subagent",
    note: "Provider-native subagent: transcript only, with no composer.",
    state: SETTLED,
    items: [PROMPT, ANSWER],
    expanded: [],
    subagentTab: READONLY_SUBAGENT,
  },
  {
    id: "older-failure",
    label: "Older page failed",
    state: SETTLED,
    items: [PROMPT, ANSWER],
    expanded: [],
    hasOlder: true,
    olderFailure: { code: "ERROR", message: "Chat history page failed to load." },
  },
  {
    id: "search",
    label: "Search hit",
    state: SETTLED,
    items: [PROMPT, ANSWER],
    expanded: [],
    reveal: { itemId: "a1", seq: 1, query: "FormData", nonce: 1 },
  },
  {
    id: "disconnected",
    label: "Disconnected",
    state: SETTLED,
    items: [PROMPT, ANSWER],
    expanded: [],
    connection: { status: "disconnected", attempt: 2, startedAt: Date.now() - 5_000 },
  },
  {
    id: "rewind-dialog",
    label: "Rewind dialog",
    state: SETTLED,
    items: HISTORY,
    expanded: [],
    rewind: {
      message:
        "The upload retries forever. Find out why, then fix it without changing the request body.",
    },
  },
  {
    id: "rewind-error",
    label: "Rewind error",
    state: SETTLED,
    items: HISTORY,
    expanded: [],
    rewind: {
      message: "How did you verify that?",
      fail: "History changed. Select the prompt again.",
    },
  },
];

function fixtureStore({
  state,
  items,
  subagents,
  failure = null,
  hasOlder = false,
  olderFailure = null,
}: Fixture): ChatStore {
  const snapshot: ChatStoreSnapshot = {
    loaded: true,
    live: failure === null,
    epoch: "fixture",
    sequence: 1,
    state,
    items,
    hasOlder,
    oldestSeq: items.length > 0 ? 1 : null,
    loadingOlder: false,
    olderFailure,
    failure,
    subagents: subagents ?? [],
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    setWatching: () => undefined,
    loadOlder: () => Promise.resolve(),
    loadWindow: () => Promise.resolve(),
    reloadHistory: () => Promise.resolve(),
    close: () => undefined,
  };
}

/** A transcript memory with the fixture's folds open; toggling still works, so the rows can be closed. */
function fixtureMemory(expanded: readonly string[]): ChatTranscriptStore {
  let memory = { anchor: undefined, atEnd: true, expanded: new Set(expanded) };
  return {
    read: () => memory,
    remember: () => undefined,
    toggle: (key) => {
      const next = new Set(memory.expanded);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      memory = { ...memory, expanded: next };
      return next;
    },
  };
}

const GROUPS = {
  Content: ["links", "markdown", "search", "write", "single-file", "several-files"],
  Lifecycle: [
    "context",
    "handoff",
    "interrupted",
    "failed",
    "agent-error",
    "stopped-history",
    "launch-error",
    "unresumable",
    "disconnected",
  ],
  Retry: [
    "retry",
    "switch-failed",
    "switch-undelivered",
    "first-turn",
    "read-failed",
    "older-failure",
    "rewind-dialog",
    "rewind-error",
  ],
  Requests: [
    "request",
    "request-confirm",
    "request-input",
    "request-editor",
    "request-permission",
    "request-multiple",
    "request-outcomes",
    "request-error",
  ],
  Attachments: ["attachments", "composer-attachments", "attachments-uploading"],
  Activity: [
    "thinking",
    "running",
    "finished",
    "agents",
    "agent-results",
    "subagent-tab",
    "subagent-readonly",
  ],
  Background: ["background-command", "background-agent", "background-group"],
  Composer: [
    "send",
    "steer",
    "pending-steer",
    "queue",
    "delivery",
    "blocked-send",
    "delivery-uncertain",
    "unknown-idle",
  ],
  History: ["history"],
  Stress: ["long-command", "long-call", "long-group", "long-transcript"],
};

function ReviewScene({ fixture }: { fixture: Fixture }) {
  // The real store learns about an older-page failure after the first read; start clean and
  // raise it after mount so the toast sees the same sequence as production.
  const [views, setViews] = useState(() => [
    fixture.olderFailure == null ? fixture : { ...fixture, olderFailure: null },
  ]);
  const [index, setIndex] = useState(0);
  const [rewind, setRewind] = useState<Fixture["rewind"]>(fixture.rewind);
  const [sessionId] = useState(() => {
    const id = `review-${fixture.id}-${crypto.randomUUID()}`;
    if (fixture.pendingAttachments !== undefined) {
      pendingFiles(id).set([...fixture.pendingAttachments]);
    }
    return id;
  });
  const view = views[index] ?? fixture;
  const { state, items } = view;
  const queue = state.queue ?? [];
  const store = useMemo(() => fixtureStore(view), [view]);
  const memory = useMemo(() => fixtureMemory(view.expanded), [view.expanded]);
  const connected = view.connection === undefined || view.connection.status === "connected";
  useEffect(() => {
    if (fixture.olderFailure == null) return undefined;
    const olderFailure = fixture.olderFailure;
    const timer = window.setTimeout(() => {
      setViews((current) =>
        current.map((entry, i) => (i === 0 ? { ...entry, olderFailure } : entry)),
      );
    }, 100);
    return () => window.clearTimeout(timer);
  }, [fixture.olderFailure]);
  function update(patch: Partial<Fixture>) {
    setViews((current) =>
      current.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)),
    );
  }
  function openView(
    label: string,
    nextItems: readonly ChatItem[],
    nextState = SETTLED,
    draft = "",
    agentId?: string,
  ) {
    setViews((current) => [
      ...current,
      {
        ...fixture,
        label,
        items: nextItems,
        state: nextState,
        expanded: [],
        subagents: [],
        draft,
        ...(agentId ? { agentId } : {}),
      },
    ]);
    setIndex(views.length);
  }
  function branch(id: string, prompt?: string) {
    const position = items.findIndex((item) => item.id === id);
    if (position < 0) return;
    const editing = prompt !== undefined;
    const before = items.slice(0, position + (editing ? 0 : 1));
    const turn =
      before.filter((item) => item.kind === "user-message" && !item.steer).length +
      (editing ? 1 : 0);
    const label = `${editing ? "Edit" : "Fork"}: Turn ${turn}`;
    const existing = views.findIndex(
      (entry) => entry.label === label && entry.items.at(-1)?.id === `${index}:${id}`,
    );
    if (existing >= 0) {
      setIndex(existing);
      return;
    }
    openView(label, before, SETTLED, prompt);
  }
  function stopAgent(id: string) {
    update({
      subagents:
        view.subagents?.map((agent) =>
          agent.id === id
            ? {
                ...agent,
                status: "canceled",
                endedAt: Date.now(),
                stoppable: false,
                pendingRequestCount: 0,
              }
            : agent,
        ) ?? [],
    });
  }
  function openAgent(agent: ChatSubagentDescriptor) {
    const existing = views.findIndex((entry) => entry.agentId === agent.id);
    if (existing >= 0) {
      setIndex(existing);
      return;
    }
    const agentItems: ChatItem[] = [
      { kind: "user-message", id: PROMPT.id, text: agent.title ?? agent.id },
      ...(agent.status === "waiting"
        ? [REQUEST]
        : agent.resultPreview
          ? [
              {
                kind: "assistant-message" as const,
                id: ANSWER.id,
                text: agent.resultPreview,
                streaming: false,
              },
            ]
          : agent.status === "running"
            ? [REASONING_LIVE]
            : [INTERRUPTED]),
    ];
    openView(
      agent.title ?? agent.id,
      agentItems,
      agent.status === "running" || agent.status === "waiting" ? BASE_STATE : SETTLED,
      "",
      agent.id,
    );
  }
  function send(text: string, remaining = queue) {
    update({
      items: [
        ...items,
        {
          kind: "user-message",
          id: crypto.randomUUID(),
          text,
          ...(state.turn === "working" ? { steer: true as const } : {}),
        },
      ],
      state: {
        ...state,
        turn: "working",
        turnStartedAt: state.turn === "working" ? state.turnStartedAt : Date.now(),
        turnEndedAt: null,
        queue: remaining,
      },
    });
  }
  const stoppedNotice =
    view.firstTurn === true ? (
      <StoppedChatNotice
        session={PENDING_FIRST_TURN_SESSION}
        onRestart={() => undefined}
        onRetryFirstTurn={() =>
          update({
            firstTurn: false,
            items: [PROMPT],
            state: {
              ...BASE_STATE,
              turn: "working",
              turnStartedAt: Date.now(),
              turnEndedAt: null,
            },
          })
        }
        onChangeFirstTurnTarget={() => undefined}
      />
    ) : view.stopped === "history" ? (
      <StoppedChatNotice
        session={STOPPED_SESSION}
        onRestart={() => undefined}
        onRetryFirstTurn={() => undefined}
      />
    ) : view.stopped === "launch-error" ? (
      <StoppedChatNotice
        session={LAUNCH_ERROR_SESSION}
        onRestart={() => undefined}
        onRetryFirstTurn={() => undefined}
      />
    ) : undefined;

  return (
    <>
      {views.length > 1 && (
        <div className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-1 text-xs">
          {views.map((entry, i) => (
            <Button
              key={i}
              size="sm"
              variant={i === index ? "outline" : "ghost"}
              onClick={() => setIndex(i)}
            >
              {i === 0 ? "Original" : entry.label}
            </Button>
          ))}
        </div>
      )}
      {view.connection !== undefined && (
        <ConnectionBanner
          state={view.connection}
          onOpenDetails={() => undefined}
          onRetry={() => update({ connection: { status: "connected" } })}
          graceMs={0}
        />
      )}
      {view.unresumable === true ? (
        <div className="flex min-h-0 flex-1 items-start justify-center p-6">
          <StoppedSession session={UNRESUMABLE_SESSION} label="codex" onRestart={() => undefined} />
        </div>
      ) : view.subagentTab !== undefined ? (
        <div className="min-h-0 flex-1">
          <ChatSubagentView
            connected={connected}
            sessionId={sessionId}
            label={view.subagentTab.title ?? undefined}
            watching={false}
            subagent={view.subagentTab}
            store={store}
            files={REVIEW_FILES}
            onSend={async (_subagentId, text) => {
              update({
                items: [...items, { kind: "user-message", id: crypto.randomUUID(), text }],
                state: {
                  ...state,
                  turn: "working",
                  turnStartedAt: state.turnStartedAt ?? Date.now(),
                  queue,
                },
              });
            }}
            onAbort={async () => {
              if (view.subagentTab === undefined) return;
              update({
                subagentTab: {
                  ...view.subagentTab,
                  status: "canceled",
                  endedAt: Date.now(),
                  stoppable: false,
                },
              });
            }}
            onRespond={async () => ({ status: "answered" })}
            autoFocus={false}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <ChatView
            key={index}
            sessionId={sessionId}
            hasInitialPrompt={view.firstTurn === true}
            connected={connected}
            stopped={stoppedNotice === undefined ? undefined : { notice: stoppedNotice }}
            reveal={view.reveal === undefined ? undefined : { ...view.reveal, subagentId: null }}
            onRefresh={() => update({ failure: null })}
            onRetrySwitch={async () => {
              const failedId = items.find(
                (item) => item.kind === "provider-switch" && item.status === "failed",
              )?.id;
              if (failedId === undefined) return;
              await new Promise((resolve) => setTimeout(resolve, 600));
              update({
                items: items.map((item) =>
                  item.id === failedId && item.kind === "provider-switch"
                    ? { ...item, status: "switched" as const, error: undefined }
                    : item,
                ),
              });
            }}
            onStopSession={async () =>
              update({ state: { ...state, sendBlocked: null, turn: "settled" } })
            }
            backgroundActivity={
              view.command ? (
                <BackgroundActivity
                  kind="command"
                  label={view.command}
                  startedAt={JOB_STARTED}
                  action={
                    <Button size="xs" variant="ghost" onClick={() => update({ command: null })}>
                      Stop
                    </Button>
                  }
                >
                  <pre className="whitespace-pre-wrap">{`$ ${view.command}\nVITE+ ready in 513 ms\nLocal: http://127.0.0.1:5186/`}</pre>
                </BackgroundActivity>
              ) : null
            }
            store={store}
            draft={view.draft ?? ""}
            attachments={REVIEW_ATTACHMENTS}
            onDraftChange={(change) =>
              setViews((current) =>
                current.map((entry, i) =>
                  i === index
                    ? {
                        ...entry,
                        draft: typeof change === "function" ? change(entry.draft ?? "") : change,
                      }
                    : entry,
                ),
              )
            }
            agent="claude"
            followUp
            canChooseAgent
            onSend={async (text, mode) => {
              if (mode !== "follow-up") return send(text);
              update({
                state: {
                  ...state,
                  queue: [
                    ...queue,
                    {
                      id: crypto.randomUUID(),
                      text,
                      selection: null,
                      revision: 1,
                      status: "queued",
                    },
                  ],
                },
              });
            }}
            onEditQueued={async ({ id, text }) => {
              const previous = queue.find((entry) => entry.id === id);
              if (!previous) return { status: "unavailable", reason: "not-found" };
              const entry = { ...previous, text, revision: (previous.revision ?? 0) + 1 };
              update({
                state: { ...state, queue: queue.map((row) => (row.id === id ? entry : row)) },
              });
              return { status: "updated", entry };
            }}
            onCancelQueued={async (id) => {
              update({ state: { ...state, queue: queue.filter((row) => row.id !== id) } });
              return { status: "canceled", text: queue.find((row) => row.id === id)?.text ?? null };
            }}
            onSendQueuedNow={async (id) => {
              const row = queue.find((entry) => entry.id === id);
              if (!row) return { status: "unavailable", reason: "not-found" };
              send(
                row.text,
                queue.filter((entry) => entry.id !== id),
              );
              return { status: state.turn === "working" ? "steered" : "sent", entryId: id };
            }}
            onRetryQueuedSwitch={async (id) => {
              update({
                state: {
                  ...state,
                  queue: queue.map((entry) =>
                    entry.id === id ? { ...entry, status: "queued" as const } : entry,
                  ),
                },
              });
            }}
            aborting={false}
            onAbort={async () =>
              update({
                state: { ...state, turn: "aborted", turnEndedAt: Date.now() },
                items: [
                  ...items.map((item): ChatItem => {
                    if ("streaming" in item) return { ...item, streaming: false };
                    if (item.kind === "user-request" && item.status === "pending")
                      return { ...item, status: "dismissed" };
                    if (item.kind === "tool-call" && item.status === "running")
                      return { ...item, status: "error" };
                    return item;
                  }),
                  { ...INTERRUPTED, id: crypto.randomUUID() },
                ],
              })
            }
            onRespond={async (id, answer) => {
              if (view.respondFailure !== undefined) {
                await new Promise((resolve) => setTimeout(resolve, 250));
                throw new Error(view.respondFailure);
              }
              if (view.agentId) {
                setViews((current) =>
                  current.map((entry) =>
                    entry.subagents?.length
                      ? {
                          ...entry,
                          subagents: entry.subagents.map((agent) =>
                            agent.id === view.agentId
                              ? { ...agent, status: "running", pendingRequestCount: 0 }
                              : agent,
                          ),
                        }
                      : entry,
                  ),
                );
              }
              update({
                items: items.map((item) =>
                  item.kind === "user-request" && item.id === id
                    ? { ...item, answer, status: "answered" }
                    : item,
                ),
              });
              return { status: "answered" };
            }}
            {...(fixture.id === "history"
              ? {
                  onForkMessage: async (item) => branch(item.id),
                  onRewindMessage: (item) => branch(item.id, item.text),
                }
              : {})}
            onOpenSubagent={openAgent}
            onAbortSubagent={async (id) => stopAgent(id)}
            onChangeModel={() => undefined}
            onChangeReasoning={() => undefined}
            files={REVIEW_FILES}
            memory={memory}
            autoFocus={false}
          />
        </div>
      )}
      {rewind !== undefined && (
        <ChatRewindDialog
          message={rewind.message}
          onClose={() => setRewind(undefined)}
          onConfirm={async () => {
            await new Promise((resolve) => setTimeout(resolve, 400));
            if (rewind.fail !== undefined) throw new Error(rewind.fail);
            setRewind(undefined);
          }}
        />
      )}
    </>
  );
}

export function ChatReview() {
  const [selected, setSelected] = useState(location.hash.slice(1) || "links");
  useEffect(() => {
    if (location.pathname !== "/chat-review") return;
    const selectHash = () => setSelected(location.hash.slice(1) || "links");
    window.addEventListener("hashchange", selectHash);
    return () => window.removeEventListener("hashchange", selectHash);
  }, []);
  const [reset, setReset] = useState(0);
  const [dark, setDark] = useState(true);
  const fixture =
    FIXTURES.find((each) => each.id === selected) ?? FIXTURES.find((each) => each.id === "links");

  if (!import.meta.env.DEV) {
    return (
      <div className="visual-main-empty">
        <span className="visual-main-empty-title">Review host unavailable.</span>
        <span>This fixture host exists only in development builds.</span>
      </div>
    );
  }
  if (fixture === undefined) return null;
  const groups = Object.entries(GROUPS);
  const group = groups.find(([, ids]) => ids.includes(fixture.id))?.[1] ?? [];
  function select(id: string) {
    if (location.pathname === "/chat-review") history.replaceState(history.state, "", `#${id}`);
    setSelected(id);
  }

  return (
    <div className="flex h-screen min-h-0 flex-col bg-canvas text-foreground">
      <div
        data-testid="chat-review-states"
        className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-2"
      >
        {groups.map(([name, ids]) => (
          <Button
            key={name}
            variant={group === ids ? "outline" : "ghost"}
            size="sm"
            onClick={() => select(ids[0] ?? "links")}
          >
            {name}
          </Button>
        ))}
        <span className="ml-auto text-xs text-muted-foreground">Development fixtures</span>
        <Button size="sm" variant="ghost" onClick={() => setReset((n) => n + 1)}>
          Reset
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-1">
        {FIXTURES.filter((each) => group.includes(each.id)).map((each) => (
          <Button
            key={each.id}
            variant={each.id === fixture.id ? "outline" : "ghost"}
            size="sm"
            onClick={() => select(each.id)}
          >
            {each.label}
          </Button>
        ))}
      </div>
      {fixture.note !== undefined && (
        <div className="border-b border-border px-4 py-1 text-xs text-muted-foreground">
          {fixture.note}
        </div>
      )}
      <ReviewScene key={`${fixture.id}:${reset}`} fixture={fixture} />
      <div className="visual-review-theme">
        <IconButton
          size="chrome"
          label={dark ? "Use light theme" : "Use dark theme"}
          icon="palette"
          onClick={() => {
            const next = !dark;
            setDark(next);
            document.documentElement.classList.toggle("dark", next);
          }}
        />
      </div>
    </div>
  );
}
