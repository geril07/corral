import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const CANDIDATE_TTL_MS = 30 * 60 * 1000;

const CandidatePayload = z.object({
  v: z.literal(1),
  exp: z.number().int(),
  projectId: z.string().min(1),
  kind: z.string().min(1),
  acpAgentId: z.string(),
  profileId: z.string().nullable(),
  storeKey: z.string().min(1),
  agentSessionId: z.string().min(1),
  launchCwd: z.string().min(1),
  view: z.enum(["chat", "terminal"]),
});
export type CandidatePayload = z.infer<typeof CandidatePayload>;

const CursorPayload = z.object({
  v: z.literal(1),
  exp: z.number().int(),
  projectId: z.string().min(1),
  kind: z.string().min(1),
  acpAgentId: z.string(),
  profileId: z.string().nullable(),
  storeKey: z.string().min(1),
  query: z.string(),
  offset: z.number().int().nonnegative(),
});
export type CursorPayload = z.infer<typeof CursorPayload>;

function sign(secret: Buffer, body: string): string {
  return createHmac("sha256", secret).update(body).digest("base64url");
}

function encode(secret: Buffer, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}

function decode<T>(secret: Buffer, token: string, schema: z.ZodType<T>): T | undefined {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = sign(secret, body);
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  )
    return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Signs and expires opaque candidate/cursor tokens; a changed server cannot revive one. */
export class CandidateKeys {
  readonly #secret: Buffer;

  constructor(secret: Buffer) {
    this.#secret = secret;
  }

  candidate(payload: Omit<CandidatePayload, "v" | "exp">): string {
    return encode(this.#secret, { ...payload, v: 1, exp: Date.now() + CANDIDATE_TTL_MS });
  }

  readCandidate(token: string): CandidatePayload | undefined {
    const payload = decode(this.#secret, token, CandidatePayload);
    return payload !== undefined && payload.exp > Date.now() ? payload : undefined;
  }

  cursor(payload: Omit<CursorPayload, "v" | "exp">): string {
    return encode(this.#secret, { ...payload, v: 1, exp: Date.now() + CANDIDATE_TTL_MS });
  }

  readCursor(token: string): CursorPayload | undefined {
    const payload = decode(this.#secret, token, CursorPayload);
    return payload !== undefined && payload.exp > Date.now() ? payload : undefined;
  }
}
