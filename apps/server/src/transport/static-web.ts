import { createReadStream, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The web build that sits beside `apps/server`; a checkout without a build simply 404s. */
export const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../../web/dist", import.meta.url));

const NO_CACHE = "no-cache";
const IMMUTABLE = "public, max-age=31536000, immutable";
const NOT_FOUND = "no-store";

const NAMED_FILES = new Set([
  "/manifest.webmanifest",
  "/favicon.ico",
  "/favicon.svg",
  "/favicon.png",
  "/apple-touch-icon.png",
]);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Serves the built web client from `webDir` on the unauthenticated listener. The app uses hash
 * routing and relative asset URLs, so there is no SPA fallback: an unknown path is a 404, never
 * `index.html`.
 */
export function serveStaticWeb(
  request: IncomingMessage,
  response: ServerResponse,
  webDir: string,
): void {
  if (request.method !== "GET" && request.method !== "HEAD") {
    notFound(response);
    return;
  }
  const pathname = requestPath(request.url ?? "/");
  if (pathname === undefined) {
    notFound(response);
    return;
  }
  if (pathname === "/" || pathname === "/index.html") {
    sendFile(request, response, join(webDir, "index.html"), NO_CACHE);
    return;
  }
  if (NAMED_FILES.has(pathname)) {
    sendFile(request, response, join(webDir, pathname), NO_CACHE);
    return;
  }
  if (pathname.startsWith("/assets/")) {
    const file = fileIn(join(webDir, "assets"), pathname.slice("/assets/".length));
    if (file === undefined) {
      notFound(response);
      return;
    }
    sendFile(request, response, file, IMMUTABLE);
    return;
  }
  if (pathname.startsWith("/icons/")) {
    const file = fileIn(join(webDir, "icons"), pathname.slice("/icons/".length));
    if (file === undefined) {
      notFound(response);
      return;
    }
    sendFile(request, response, file, NO_CACHE);
    return;
  }
  notFound(response);
}

/**
 * The raw path, before `new URL` folds `..` or `%2e%2e` away. The allowlist rejects those
 * segments itself, and a normalized path would turn a traversal attempt into a valid file.
 */
function requestPath(target: string): string | undefined {
  if (!target.startsWith("/")) return undefined;
  const query = target.indexOf("?");
  return query === -1 ? target : target.slice(0, query);
}

/** A file strictly inside `root`, or undefined for a rejected or missing path. */
function fileIn(root: string, rawRelative: string): string | undefined {
  let relative: string;
  try {
    relative = decodeURIComponent(rawRelative);
  } catch {
    return undefined;
  }
  // A backslash is a path separator on Windows and never a name the build emits; a NUL cannot
  // name a file at all.
  if (relative.includes("\0") || relative.includes("\\")) return undefined;
  const segments = relative.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, ...segments);
  if (!candidate.startsWith(resolvedRoot + sep)) return undefined;
  try {
    // Resolve symlinks too: a build file that links outside the allowlisted directory is not
    // part of the allowlist even though its path text looks like it is.
    const realRoot = realpathSync(resolvedRoot);
    const realFile = realpathSync(candidate);
    if (!realFile.startsWith(realRoot + sep)) return undefined;
    if (!statSync(realFile).isFile()) return undefined;
    return realFile;
  } catch {
    return undefined;
  }
}

function sendFile(
  request: IncomingMessage,
  response: ServerResponse,
  filePath: string,
  cacheControl: string,
): void {
  let size: number;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      notFound(response);
      return;
    }
    size = stats.size;
  } catch {
    notFound(response);
    return;
  }
  response.writeHead(200, {
    "cache-control": cacheControl,
    "content-length": String(size),
    "content-type": CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "x-content-type-options": "nosniff",
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on("error", () => response.destroy());
  stream.pipe(response);
}

function notFound(response: ServerResponse): void {
  response.writeHead(404, { "cache-control": NOT_FOUND }).end();
}
