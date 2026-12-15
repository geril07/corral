import { Store } from "@corral/client/store";
import { ChatSendInput } from "@corral/protocol/rpc";
import type { ChatAttachmentRef } from "@corral/protocol/chat";
import { readyAttachment, type PendingAttachment } from "./chat-attachments.tsx";

export interface PendingUpload {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

// Uploads outlive their pane. The document owns blob URLs until removal, send or unload.
class PendingFiles extends Store<PendingAttachment[]> {
  readonly uploads = new Map<string, PendingUpload>();
  readonly change = (
    update: PendingAttachment[] | ((current: PendingAttachment[]) => PendingAttachment[]),
  ) => this.set(typeof update === "function" ? update(this.getSnapshot()) : update);
  merged(refs: readonly ChatAttachmentRef[]) {
    const current = this.getSnapshot();
    const ids = new Set(current.map((entry) => entry.attachment?.id));
    return [...current, ...refs.filter((ref) => !ids.has(ref.id)).map(readyAttachment)];
  }
  checkRestore(refs: readonly ChatAttachmentRef[]) {
    const ids = this.merged(refs).map((entry) => entry.attachment?.id);
    if (!ChatSendInput.shape.attachmentIds.safeParse(ids).success)
      throw new Error("Resolve pending attachments or reduce the number of files before editing.");
  }
  readonly append = (refs: readonly ChatAttachmentRef[]) => {
    if (refs.length) this.set(this.merged(refs));
  };
}
const sessions = new Map<string, PendingFiles>();
export function pendingFiles(sessionId: string | undefined) {
  if (sessionId === undefined) return new PendingFiles([]);
  let files = sessions.get(sessionId);
  if (!files) {
    files = new PendingFiles([]);
    sessions.set(sessionId, files);
  }
  return files;
}
