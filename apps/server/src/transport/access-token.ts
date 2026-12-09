import { randomBytes } from "node:crypto";
import { tokensEqual } from "../status/status-token.ts";

/** Random per server run; it proves a socket comes from a holder of the endpoint file. */
export function newAccessToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time; a wrong or missing access token is refused before any route is chosen. */
export function accessTokenMatches(expected: string, given: string | undefined): boolean {
  return given !== undefined && given.length > 0 && tokensEqual(expected, given);
}
