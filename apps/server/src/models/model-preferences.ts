import { createHash } from "node:crypto";
import { readFileSync, unwatchFile, watchFile } from "node:fs";
import { z } from "zod";
import { ChatModelRef } from "@corral/protocol/chat";
import {
  ModelPolicy,
  ModelRule,
  defaultModelPolicy,
  modelScopeKey,
  type ModelPreferences,
  ModelScope,
  type ModelTargetOrder,
} from "@corral/protocol/models";
import { modelsFilePath } from "@corral/protocol/server-endpoint";
import { ChangeFeed } from "../changes/change-feed.ts";
import { writeFileAtomic } from "../storage/atomic-write.ts";

const StoredRule = z.discriminatedUnion("type", [
  ModelRule.options[0],
  ModelRule.options[1].extend({ provider: ModelRule.options[1].shape.provider.default(null) }),
]);
const StoredModelRef = ChatModelRef.extend({
  provider: ChatModelRef.shape.provider.default(null),
});
const StoredPolicy = z
  .object({
    mode: z.enum(["all", "allow"]).default("all"),
    allow: z.array(StoredRule).default([]),
    deny: z.array(StoredRule).default([]),
    favorites: z.array(StoredModelRef).default([]),
    providerOrder: z.array(z.string()).max(10000).default([]),
    modelOrder: z.array(StoredModelRef).max(10000).default([]),
  })
  .strict();
const StoredScope = ModelScope.extend({
  profileId: ModelScope.shape.profileId.default(null),
}).strict();
const StoredPreference = z.object({ scope: StoredScope, policy: StoredPolicy }).strict();
const PreferenceFile = z
  .object({
    preferences: z.array(StoredPreference).max(10000).default([]),
    targetOrder: z.array(StoredScope).max(1000).default([]),
  })
  .strict();

export class ModelPreferencesChangedError extends Error {}
export class ModelPreferencesConfigError extends Error {
  constructor() {
    super("Could not read model preferences. Check models.json before saving.");
  }
}

/** The model-preference config is separate so UI saves never rewrite the user's launch config. */
export class ModelPreferencesStore {
  readonly #file: string;
  readonly #changes = new ChangeFeed();
  readonly #listener: () => void;
  #signature = "";
  #closed = false;

  constructor(configDir: string) {
    this.#file = modelsFilePath(configDir);
    this.#listener = () => this.#notify();
    this.#notify();
    // watchFile also follows atomic replacement and a config directory created after startup.
    watchFile(this.#file, { persistent: false, interval: 250 }, this.#listener);
  }

  #read(): { records: ModelPreferences[]; targetOrder: ModelScope[] } {
    let text: string;
    try {
      text = readFileSync(this.#file, "utf8");
    } catch (error) {
      if (isMissing(error)) return { records: [], targetOrder: [] };
      throw new ModelPreferencesConfigError();
    }
    try {
      const file = PreferenceFile.parse(JSON.parse(text));
      const seen = new Set<string>();
      const records = file.preferences
        .map(({ scope, policy: stored }) => {
          const key = modelScopeKey(scope);
          if (seen.has(key)) throw new ModelPreferencesConfigError();
          seen.add(key);
          // Normalize defaults so the revision tracks the effective policy, not file formatting.
          const policy = ModelPolicy.parse(stored);
          // Content, not a hand-maintained counter: an external edit must invalidate stale saves.
          const revision = Number.parseInt(
            createHash("sha256")
              .update(JSON.stringify({ scope, policy }))
              .digest("hex")
              .slice(0, 13),
            16,
          );
          return { scope, revision: revision || 1, policy };
        })
        .toSorted((a, b) => modelScopeKey(a.scope).localeCompare(modelScopeKey(b.scope)));
      const orderSeen = new Set<string>();
      const targetOrder: ModelScope[] = [];
      for (const stored of file.targetOrder) {
        const scope = ModelScope.parse(stored);
        const key = modelScopeKey(scope);
        if (orderSeen.has(key)) throw new ModelPreferencesConfigError();
        orderSeen.add(key);
        targetOrder.push(scope);
      }
      return { records, targetOrder };
    } catch {
      // Parser diagnostics can quote arbitrary file contents; never put those on the wire.
      throw new ModelPreferencesConfigError();
    }
  }

  #write(records: readonly ModelPreferences[], targetOrder: readonly ModelScope[]): void {
    const preferences = records
      .map((record) => ({ scope: record.scope, policy: record.policy }))
      .toSorted((a, b) => modelScopeKey(a.scope).localeCompare(modelScopeKey(b.scope)));
    const document: { preferences: typeof preferences; targetOrder?: ModelScope[] } = {
      preferences,
    };
    if (targetOrder.length > 0) document.targetOrder = [...targetOrder];
    writeFileAtomic(this.#file, `${JSON.stringify(document, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    });
  }

  list(): ModelPreferences[] {
    return this.#read().records;
  }

  get(scope: ModelScope): ModelPreferences {
    return (
      this.list().find((row) => modelScopeKey(row.scope) === modelScopeKey(scope)) ?? {
        scope,
        revision: 0,
        policy: defaultModelPolicy(),
      }
    );
  }

  save(input: ModelPreferences): ModelPreferences {
    if (this.#closed) throw new Error("The model preference store is closed.");
    const { records, targetOrder } = this.#read();
    const key = modelScopeKey(input.scope);
    const current = records.find((record) => modelScopeKey(record.scope) === key);
    if ((current?.revision ?? 0) !== input.revision) throw new ModelPreferencesChangedError();
    const policy = ModelPolicy.parse(input.policy);
    const preferences = records.filter((record) => modelScopeKey(record.scope) !== key);
    preferences.push({ scope: input.scope, revision: 0, policy });
    this.#write(preferences, targetOrder);
    this.#notify();
    return this.get(input.scope);
  }

  targetOrder(): ModelTargetOrder {
    const { targetOrder } = this.#read();
    const revision = targetOrder.length
      ? Number.parseInt(
          createHash("sha256").update(JSON.stringify(targetOrder)).digest("hex").slice(0, 13),
          16,
        ) || 1
      : 0;
    return { revision, order: targetOrder };
  }

  saveTargetOrder(input: { revision: number; order: ModelScope[] }): ModelTargetOrder {
    if (this.#closed) throw new Error("The model preference store is closed.");
    const current = this.targetOrder();
    if (current.revision !== input.revision) throw new ModelPreferencesChangedError();
    const seen = new Set<string>();
    const order: ModelScope[] = [];
    for (const scope of input.order) {
      const parsed = ModelScope.parse(scope);
      const key = modelScopeKey(parsed);
      if (seen.has(key)) throw new ModelPreferencesConfigError();
      seen.add(key);
      order.push(parsed);
    }
    const { records } = this.#read();
    this.#write(records, order);
    return this.targetOrder();
  }

  watch(signal: AbortSignal | undefined): AsyncGenerator<ModelPreferences[]> {
    return this.#changes.watch(() => this.list(), signal);
  }

  close(): void {
    this.#closed = true;
    unwatchFile(this.#file, this.#listener);
  }

  #notify(): void {
    let signature: string;
    try {
      signature = JSON.stringify(this.list());
    } catch {
      signature = "unreadable";
    }
    if (signature === this.#signature) return;
    this.#signature = signature;
    this.#changes.notify();
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
