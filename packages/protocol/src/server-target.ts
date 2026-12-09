/** A server's WebSocket base URL and the per-run access token a client must present. */
export interface ServerTarget {
  url: string;
  accessToken: string;
}
