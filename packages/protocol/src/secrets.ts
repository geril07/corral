import { z } from "zod";
import { authenticated } from "./auth.ts";

/**
 * A secret's name and its file name under `<dataDir>/secrets/`: a leading alphanumeric, then up to
 * 63 of the same plus `.`, `_` and `-`. It rejects path separators, a leading dot and `..`.
 */
export const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The most a secret may hold in UTF-8 bytes; a PEM key fits with room to spare. */
export const MAX_SECRET_VALUE_BYTES = 16384;

export function isValidSecretName(name: string): boolean {
  // `$` also matches before a final newline, so compare the whole match with the input.
  return SECRET_NAME.exec(name)?.[0] === name;
}

const secretInvalid = {
  SECRET_INVALID: { status: 422, data: z.object({ message: z.string() }) },
};

/**
 * Secret values are write-only: no reply carries one. Inputs keep plain strings so the handler can
 * validate and answer `422 SECRET_INVALID`; a schema check here would surface an opaque 400 instead.
 */
export const secretsContract = {
  list: authenticated.output(z.object({ names: z.array(z.string()) })),
  set: authenticated
    .errors(secretInvalid)
    .input(z.object({ name: z.string(), value: z.string() }))
    .output(z.object({ name: z.string() })),
  delete: authenticated
    .errors(secretInvalid)
    .input(z.object({ name: z.string() }))
    .output(z.object({ deleted: z.boolean() })),
};
