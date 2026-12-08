import { PROTOCOL_VERSION } from "@corral/protocol/handshake";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { publishEndpoint } from "./lifecycle/endpoint.ts";
import { formatPairingOutput, pairingAccessSupported, runPairCli } from "./pair.ts";
import { encodeQrMatrix, renderTerminalQr, type QrMatrix } from "./pair-qr.ts";
import { startServer, type RunningServer } from "./transport/server.ts";

let root: string;
let stateDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "corral-pair-"));
  stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  vi.stubEnv("CORRAL_CONFIG_DIR", join(root, "config"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function run(
  argv: readonly string[] = ["--state-dir", stateDir],
  env: Readonly<Record<string, string | undefined>> = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return runPairCli({
    env,
    homeDir: root,
    argv,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  }).then((code) => ({ code, stdout: stdout.join(""), stderr: stderr.join("") }));
}

async function withServer(
  options: Partial<Parameters<typeof startServer>[0]>,
  body: (server: RunningServer) => Promise<void>,
): Promise<void> {
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: join(root, "data"),
    ...options,
  });
  try {
    await body(server);
  } finally {
    await server.close();
  }
}

function publish(server: RunningServer): void {
  publishEndpoint(stateDir, {
    pid: process.pid,
    url: server.url,
    capability: server.capability,
    protocolVersion: PROTOCOL_VERSION,
    startedAt: Date.now(),
  });
}

const PAIRING_LINK = "https://corral.example.test/#/pair?code=ABCD-EFGH-JKLM";

test(
  "pair mints a code against a running server and prints the URL, expiry and QR",
  { timeout: 30_000 },
  async () => {
    await withServer({ publicUrl: "https://corral.example.test" }, async (server) => {
      publish(server);
      const result = await run();

      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      const code =
        /^Pairing code: ([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})$/m.exec(
          result.stdout,
        )?.[1];
      expect(code).toBeDefined();
      expect(result.stdout).toContain(
        `Pairing URL:  https://corral.example.test/#/pair?code=${code}`,
      );
      expect(result.stdout).toMatch(
        /^Expires: {6}\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \(about \d+ minutes? left\)$/m,
      );
      const qrLines = result.stdout.split("\n").filter((line) => /[█▀▄]/.test(line));
      expect(qrLines.length).toBeGreaterThan(5);
      expect(qrLines.every((line) => /^[█▀▄ ]+$/.test(line))).toBe(true);
    });
  },
);

test(
  "a loopback-only server prints the code and a public-url hint without a QR",
  { timeout: 30_000 },
  async () => {
    await withServer({}, async (server) => {
      publish(server);
      const result = await run();

      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(
        /^Pairing code: [0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){2}$/m,
      );
      expect(result.stdout).toContain("Pairing URL:  unavailable");
      expect(result.stdout).toContain("--public-url");
      expect(result.stdout).toContain("--host 0.0.0.0");
      expect(result.stdout).not.toMatch(/[█▀▄]/);
    });
  },
);

test("reads CORRAL_STATE_DIR when --state-dir is absent", { timeout: 30_000 }, async () => {
  await withServer({}, async (server) => {
    publish(server);
    const result = await run([], { CORRAL_STATE_DIR: stateDir });

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^Pairing code: /m);
  });
});

test("the primary link is followed by every other reachable endpoint", () => {
  const now = Date.now();
  const output = formatPairingOutput(
    {
      code: "ABCD-EFGH-JKLM",
      url: "https://corral.example.test/#/pair?code=ABCD-EFGH-JKLM",
      expiresAt: now + 5 * 60_000,
    },
    {
      listenHost: "0.0.0.0",
      listenPort: 4000,
      loopbackOnly: false,
      domains: [{ origin: "https://corral.example.test", source: "cli", createdAt: null }],
      endpoints: [
        {
          origin: "https://corral.example.test",
          kind: "https-domain",
          label: "corral.example.test",
          source: "cli",
        },
        {
          origin: "http://192.168.1.20:4000",
          kind: "lan",
          label: "192.168.1.20 (eth0)",
          source: "detected",
        },
        {
          origin: "http://100.100.1.2:4000",
          kind: "tailscale",
          label: "100.100.1.2 (tailscale0)",
          source: "detected",
        },
      ],
    },
    now,
  );

  expect(output).toContain("Alternate:    http://192.168.1.20:4000/#/pair?code=ABCD-EFGH-JKLM");
  expect(output).toContain("Alternate:    http://100.100.1.2:4000/#/pair?code=ABCD-EFGH-JKLM");
  expect(output).not.toContain("Alternate:    https://corral.example.test");
});

test("a server without the access capability still prints the code, URL and QR", () => {
  const now = Date.now();
  const output = formatPairingOutput(
    {
      code: "ABCD-EFGH-JKLM",
      url: "https://corral.example.test/#/pair?code=ABCD-EFGH-JKLM",
      expiresAt: now + 5 * 60_000,
    },
    undefined,
    now,
  );

  expect(pairingAccessSupported(["devices.pairing.v1"])).toBe(false);
  expect(pairingAccessSupported(["devices.pairing.v1", "devices.access.v1"])).toBe(true);
  expect(output).toContain("Pairing code: ABCD-EFGH-JKLM");
  expect(output).toContain("Pairing URL:  https://corral.example.test/#/pair?code=ABCD-EFGH-JKLM");
  expect(output).not.toContain("Alternate:");
  expect(output).toMatch(/[█▀▄]/);
});

test("an empty endpoint list adds no alternates and keeps the primary link", () => {
  const now = Date.now();
  const output = formatPairingOutput(
    {
      code: "ABCD-EFGH-JKLM",
      url: "https://corral.example.test/#/pair?code=ABCD-EFGH-JKLM",
      expiresAt: now + 5 * 60_000,
    },
    {
      listenHost: "127.0.0.1",
      listenPort: 4000,
      loopbackOnly: true,
      domains: [],
      endpoints: [],
    },
    now,
  );

  expect(output).toContain("Pairing URL:  https://corral.example.test/#/pair?code=ABCD-EFGH-JKLM");
  expect(output).not.toContain("Alternate:");
});

test("a missing endpoint file fails with a readable error", async () => {
  const result = await run();

  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("no running Corral server found");
  expect(result.stderr).toContain("endpoint.json");
  expect(result.stderr).not.toContain("    at ");
});

test("an endpoint whose server is gone fails without a stack trace", async () => {
  writeFileSync(
    join(stateDir, "endpoint.json"),
    JSON.stringify({
      pid: process.pid,
      url: "ws://127.0.0.1:1",
      capability: "test-capability",
      protocolVersion: PROTOCOL_VERSION,
      startedAt: Date.now(),
    }),
  );

  const result = await run();

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("cannot create a pairing code");
  expect(result.stderr).not.toContain("    at ");
});

function expectFinder(matrix: QrMatrix, left: number, top: number): void {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const distance = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      expect(matrix.modules[top + dy]![left + dx]).toBe(distance !== 2);
    }
  }
}

function readFormatBits(matrix: QrMatrix): number {
  const coordinates: [number, number][] = [];
  for (let index = 0; index <= 5; index++) coordinates.push([8, index]);
  coordinates.push([8, 7], [8, 8], [7, 8]);
  for (let index = 9; index < 15; index++) coordinates.push([14 - index, 8]);
  let bits = 0;
  for (let index = 0; index < coordinates.length; index++) {
    const [x, y] = coordinates[index]!;
    if (matrix.modules[y]![x]) bits |= 1 << index;
  }
  return bits;
}

function expectedFormatBits(level: "L" | "M", mask: number): number {
  const data = ((level === "L" ? 1 : 0) << 3) | mask;
  let remainder = data;
  for (let bit = 0; bit < 10; bit++) {
    remainder = (remainder << 1) ^ (((remainder >>> 9) & 1) * 0x537);
  }
  return ((data << 10) | remainder) ^ 0x5412;
}

test("the known L/mask-0 format value pins the BCH prefix", () => {
  expect(expectedFormatBits("L", 0)).toBe(0x77c4);
});

test("matrices use standard sizes and carry finders, timing and format bits", () => {
  for (const text of ["HELLO WORLD", PAIRING_LINK, "x".repeat(120)]) {
    const matrix = encodeQrMatrix(text);
    const size = matrix.modules.length;
    expect(matrix.version).toBeGreaterThanOrEqual(1);
    expect(matrix.version).toBeLessThanOrEqual(10);
    expect(size).toBe(21 + 4 * (matrix.version - 1));
    expect(matrix.modules.every((row) => row.length === size)).toBe(true);

    expectFinder(matrix, 0, 0);
    expectFinder(matrix, size - 7, 0);
    expectFinder(matrix, 0, size - 7);

    // Alignment patterns can interrupt the timing line, so only the stretch near the finder is
    // free of them on every version.
    for (let index = 8; index <= 12; index++) {
      expect(matrix.modules[6]![index]).toBe(index % 2 === 0);
      expect(matrix.modules[index]![6]).toBe(index % 2 === 0);
    }

    expect(readFormatBits(matrix)).toBe(expectedFormatBits(matrix.errorCorrection, matrix.mask));
  }
});

test("URLs of different lengths fit versions 1-10 and keep the quiet zone", () => {
  for (const text of [
    "ABCD",
    PAIRING_LINK,
    `https://corral.example.test/#/pair?code=${"A".repeat(60)}`,
    `https://corral.example.test/#/pair?code=${"B".repeat(105)}`,
    "C".repeat(250),
  ]) {
    const matrix = encodeQrMatrix(text);
    const size = matrix.modules.length;
    const lines = renderTerminalQr(matrix).split("\n");
    expect(lines).toHaveLength(Math.ceil((size + 8) / 2));
    for (const line of lines) {
      expect(line).toHaveLength(size + 8);
      expect(line).toMatch(/^[█▀▄ ]+$/);
      expect(line.slice(0, 4)).toBe("    ");
      expect(line.slice(-4)).toBe("    ");
    }
    expect(lines[0]).toBe(" ".repeat(size + 8));
    expect(lines[1]).toBe(" ".repeat(size + 8));
    expect(lines[lines.length - 1]).toBe(" ".repeat(size + 8));
    expect(lines[lines.length - 2]).toBe(" ".repeat(size + 8));
  }
});

test("a payload beyond version 10 is refused instead of producing a broken matrix", () => {
  expect(() => encodeQrMatrix("x".repeat(300))).toThrow(/too long/);
});
