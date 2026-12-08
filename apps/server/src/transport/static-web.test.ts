import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { serveStaticWeb } from "./static-web.ts";

interface Served {
  origin: string;
  close(): Promise<void>;
}

function serve(webDir: string): Promise<Served> {
  const server: Server = createServer((incoming, outgoing) => {
    serveStaticWeb(incoming, outgoing, webDir);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error(`unexpected address ${address}`));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** A request whose path reaches the handler unnormalized, unlike `fetch` and `new URL`. */
function request(
  served: Served,
  path: string,
  method = "GET",
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const origin = new URL(served.origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: origin.hostname, port: origin.port, path, method },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

let root: string;
let webDir: string;
let web: Served;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "corral-web-"));
  webDir = join(root, "web");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  mkdirSync(join(webDir, "icons"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Corral</title>");
  writeFileSync(join(webDir, "assets", "app-abc.js"), "console.log('app')");
  writeFileSync(join(webDir, "manifest.webmanifest"), "{}");
  writeFileSync(join(webDir, "icons", "icon.svg"), "<svg/>");
  writeFileSync(join(root, "secret.txt"), "not public");
  symlinkSync(join(root, "secret.txt"), join(webDir, "assets", "leak.txt"));
  web = await serve(webDir);
});

afterEach(async () => {
  await web.close();
  rmSync(root, { recursive: true, force: true });
});

test("the app entry is revalidated and carries no validator headers", async () => {
  for (const path of ["/", "/index.html"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- two aliases of one file
    const response = await request(web, path);
    expect(response.status).toBe(200);
    expect(response.body).toContain("<title>Corral</title>");
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers.etag).toBeUndefined();
    expect(response.headers["last-modified"]).toBeUndefined();
  }
});

test("hashed assets are immutable, and HEAD returns the same status and headers with no body", async () => {
  const get = await request(web, "/assets/app-abc.js");
  expect(get.status).toBe(200);
  expect(get.body).toBe("console.log('app')");
  expect(get.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  expect(get.headers["content-type"]).toBe("text/javascript; charset=utf-8");

  const head = await request(web, "/assets/app-abc.js", "HEAD");
  expect(head.status).toBe(200);
  expect(head.body).toBe("");
  expect(head.headers["content-length"]).toBe(String(Buffer.byteLength(get.body)));
  expect(head.headers["cache-control"]).toBe(get.headers["cache-control"]);
  expect(head.headers["content-type"]).toBe(get.headers["content-type"]);
});

test("a missing, traversing or escaping asset is a 404, never the app entry", async () => {
  for (const path of [
    "/assets/missing.js",
    "/assets/../index.html",
    "/assets/%2e%2e/index.html",
    "/assets/%2e%2e%2findex.html",
    "/assets/leak.txt",
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each path is a separate rejection case
    const response = await request(web, path);
    expect(response.status).toBe(404);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toBe("");
  }
});

test("the manifest, icons and root icons are revalidated; unknown paths are 404", async () => {
  for (const path of ["/manifest.webmanifest", "/icons/icon.svg"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- two allowlisted files
    const response = await request(web, path);
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  }
  expect((await request(web, "/manifest.webmanifest")).headers["content-type"]).toBe(
    "application/manifest+json; charset=utf-8",
  );
  expect((await request(web, "/icons/icon.svg")).headers["content-type"]).toBe("image/svg+xml");

  const unknown = await request(web, "/some/deep/link");
  expect(unknown.status).toBe(404);
  expect(unknown.headers["cache-control"]).toBe("no-store");

  const missingIcon = await request(web, "/favicon.ico");
  expect(missingIcon.status).toBe(404);
  expect(missingIcon.headers["cache-control"]).toBe("no-store");
});

test("a non-GET or HEAD request is not served by the static listener", async () => {
  const response = await request(web, "/", "POST");
  expect(response.status).toBe(404);
  expect(response.headers["cache-control"]).toBe("no-store");
});

test("a missing web directory answers 404 instead of throwing", async () => {
  const absent = await serve(join(root, "absent"));
  try {
    for (const path of ["/", "/index.html", "/assets/app-abc.js", "/manifest.webmanifest"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- every allowlisted shape is checked
      const response = await request(absent, path);
      expect(response.status).toBe(404);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  } finally {
    await absent.close();
  }
});
