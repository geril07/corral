/**
 * The public HTTPS address a remote client dials; it names the server's origin and nothing else.
 * A path, query, credentials or fragment would silently become a prefix or a secret in client
 * links, so they are refused instead of normalized away.
 */
export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid public URL "${raw}": expected an absolute https URL`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`invalid public URL "${raw}": the protocol must be https`);
  }
  if (url.hostname === "") {
    throw new Error(`invalid public URL "${raw}": the host must not be empty`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`invalid public URL "${raw}": credentials are not allowed`);
  }
  if (url.search !== "") {
    throw new Error(`invalid public URL "${raw}": a query is not allowed`);
  }
  if (url.hash !== "") {
    throw new Error(`invalid public URL "${raw}": a fragment is not allowed`);
  }
  if (url.pathname !== "" && url.pathname !== "/") {
    throw new Error(`invalid public URL "${raw}": a path is not allowed`);
  }
  return url;
}
