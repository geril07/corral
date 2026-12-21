import { OWNER_SCOPES, type AuthScope, type Principal } from "@corral/protocol/auth";
import { EMPTY_CONFIG_REVISION } from "@corral/protocol/config";
import { ACCESS_TOKEN_REFUSED_CLOSE_CODE, PROTOCOL_VERSION } from "@corral/protocol/handshake";
import { expect, test, vi } from "vite-plus/test";
import { counter, sh } from "../../test/programs.ts";
import { connectRpc } from "../../test/rpc-client.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { StreamClient } from "../../test/stream-client.ts";
import {
  LOCAL_BOOTSTRAP_PRINCIPAL_ID,
  createAdmissionService,
  type AdmissionService,
} from "../auth/admission.ts";
import { TerminalSession } from "../terminals/terminal-session.ts";

const READ_ONLY = "test-read-only";
const WRITE_ONLY = "test-write-only";
const TERMINAL_READ_ONLY = "test-terminal-read";
const LOSING_TERMINAL_READ = "test-losing-terminal-read";
const REVOCABLE = "test-revocable";
const EXPIRING = "test-expiring";

function principal(id: string, scopes: readonly AuthScope[]): Principal {
  return { id, kind: "local-bootstrap", scopes };
}

let admission: AdmissionService;
let bootstrapAdmission: AdmissionService;
let withdrawTerminalRead: () => void = () => undefined;
const server = useServer({
  admissionFactory: ({ accessToken, registry }) => {
    const bootstrap = createAdmissionService({ accessToken, registry });
    bootstrapAdmission = bootstrap;
    const principals = new Map<string, Principal>([
      [READ_ONLY, principal(READ_ONLY, ["read"])],
      [WRITE_ONLY, principal(WRITE_ONLY, ["read", "write"])],
      [TERMINAL_READ_ONLY, principal(TERMINAL_READ_ONLY, ["terminal:read"])],
      [LOSING_TERMINAL_READ, principal(LOSING_TERMINAL_READ, ["terminal:read"])],
      [REVOCABLE, principal(REVOCABLE, OWNER_SCOPES)],
      [EXPIRING, principal(EXPIRING, OWNER_SCOPES)],
    ]);
    // A live revocation that keeps the principal resolvable, so the next frame is what refuses it.
    withdrawTerminalRead = () => {
      principals.set(LOSING_TERMINAL_READ, principal(LOSING_TERMINAL_READ, ["read"]));
    };
    const revoked = new Set<string>();
    const service: AdmissionService = {
      admitAccessToken(token) {
        if (revoked.has(token)) return null;
        return principals.get(token) ?? bootstrap.admitAccessToken(token);
      },
      admitDeviceSecret() {
        return null;
      },
      admitWsTicket() {
        return null;
      },
      resolvePrincipal(id) {
        if (revoked.has(id)) return null;
        return principals.get(id) ?? bootstrap.resolvePrincipal(id);
      },
      revokePrincipal(id) {
        revoked.add(id);
        // The expiring principal leaves its socket open so the next call reaches the middleware
        // and observes the typed refusal instead of the socket teardown that precedes it.
        if (id !== EXPIRING) registry.revoke(id);
      },
      hasScope: (caller, scope) => bootstrap.hasScope(caller, scope),
    };
    admission = service;
    return service;
  },
});

test("server.info reports the server identity and the owner principal", async () => {
  const api = await server.rpc();
  const info = await api.server.info();

  expect(info.protocolVersion).toBe(PROTOCOL_VERSION);
  expect(info.features).toEqual([
    "models.progress.v1",
    "models.selection.v1",
    "devices.pairing.v1",
    "devices.access.v1",
    "devices.rename.v1",
    "config.write.v1",
    "secrets.store.v1",
    "tasks.attachments.v1",
    "sessions.import.v1",
    "files.search.v1",
    "files.readText.v1",
    "files.list.v1",
    "changes.compare.v1",
    "changes.refs.v1",
    "composer.commands.v1",
    "composer.inlineAttachments.v1",
    "composer.reviewComments.v1",
  ]);
  expect(info.serverId).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  expect(info.principal).toEqual({
    id: "local-bootstrap",
    kind: "local-bootstrap",
    scopes: OWNER_SCOPES,
  });
});

test("a read-only principal reads and is refused every write", async () => {
  const client = await connectRpc(server.url, READ_ONLY);
  try {
    expect((await client.api.server.info()).principal.scopes).toEqual(["read"]);
    for await (const projects of await client.api.projects.watch()) {
      expect(projects).toEqual([]);
      break;
    }
    await expect(
      client.api.changes.refs({ taskId: "missing", workspaceRevision: 0 }),
    ).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    await expect(
      client.api.tasks.create({
        projectId: null,
        title: "not allowed",
        workspace: { type: "scratch" },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      client.api.files.openEditor({
        scope: { sessionId: "any" },
        path: "file.ts",
        size: { cols: 80, rows: 24 },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      client.api.config.update({
        expectedRevision: EMPTY_CONFIG_REVISION,
        patch: { tasks: { branchPrefix: "forbidden/" } },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    client.close();
  }
});

test("read and write without terminal:write cannot create or close a terminal", async () => {
  const client = await connectRpc(server.url, WRITE_ONLY);
  try {
    await expect(
      client.api.terminals.create({ ...sh("read x"), size: { cols: 80, rows: 24 } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(client.api.terminals.close({ id: "missing" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  } finally {
    client.close();
  }
});

test("a principal revoked between calls receives UNAUTHORIZED", async () => {
  const client = await connectRpc(server.url, EXPIRING);
  try {
    await expect(client.api.server.info()).resolves.toMatchObject({ serverId: expect.any(String) });
    admission.revokePrincipal(EXPIRING);
    await expect(client.api.server.info()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  } finally {
    client.close();
  }
});

test("revocation closes RPC and terminal sockets with 4002 and ends a live watch", async () => {
  const client = await connectRpc(server.url, REVOCABLE);
  let stream: StreamClient | undefined;
  try {
    const terminal = await client.api.terminals.create({
      ...sh("read x"),
      size: { cols: 80, rows: 24 },
    });
    stream = await StreamClient.connect(server.url, terminal.id, { accessToken: REVOCABLE });

    const watch = await client.api.projects.watch();
    const iterator = watch[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    const pending = iterator.next().then(
      (result) => ({ kind: "done" as const, result }),
      () => ({ kind: "aborted" as const }),
    );

    admission.revokePrincipal(REVOCABLE);

    await expect(client.closed).resolves.toMatchObject({ code: ACCESS_TOKEN_REFUSED_CLOSE_CODE });
    expect(await stream.waitForClose()).toMatchObject({ code: ACCESS_TOKEN_REFUSED_CLOSE_CODE });
    const settled = await within(pending, "the watch iterator to end");
    expect(settled.kind === "aborted" || settled.result.done).toBe(true);
  } finally {
    stream?.close();
    client.close();
  }
});

test("revoking the bootstrap principal detaches its terminal before the close handshake", async () => {
  const detach = vi.spyOn(TerminalSession.prototype, "detach");
  const info = await server.createTerminal(counter);
  const stream = await server.attach(info.id);
  try {
    await stream.waitFor(() => stream.snapshots.length === 1, "the snapshot");

    bootstrapAdmission.revokePrincipal(LOCAL_BOOTSTRAP_PRINCIPAL_ID);

    // Synchronous: no event-loop turn has let the peer answer the Close frame yet.
    expect(admission.resolvePrincipal(LOCAL_BOOTSTRAP_PRINCIPAL_ID)).toBeNull();
    expect(detach).toHaveBeenCalledTimes(1);

    expect(await stream.waitForClose()).toMatchObject({ code: ACCESS_TOKEN_REFUSED_CLOSE_CODE });
    // The stream's own close listener runs the same teardown; it must not detach twice.
    expect(detach).toHaveBeenCalledTimes(1);
  } finally {
    detach.mockRestore();
  }
});

test("a principal without terminal:read gets 1008 and no snapshot", async () => {
  const info = await server.createTerminal(sh("read x"));
  const client = await StreamClient.connect(server.url, info.id, { accessToken: READ_ONLY });
  try {
    expect(await client.waitForClose()).toMatchObject({
      code: 1008,
      reason: "FORBIDDEN",
    });
    expect(client.messages).toEqual([]);
    expect(client.outputBytes).toBe(0);
  } finally {
    client.close();
  }
});

test("terminal:read may ack flow-control receipts", async () => {
  const info = await server.createTerminal(counter);
  const reader = await StreamClient.connect(server.url, info.id, {
    accessToken: TERMINAL_READ_ONLY,
    ack: false,
  });
  try {
    await reader.waitFor(() => reader.snapshots.length === 1, "the snapshot");
    reader.ackAll();
    await reader.waitFor(() => reader.outputBytes > 0, "output after the ack");
    expect(reader.closed).toBeUndefined();
  } finally {
    reader.close();
  }
});

test("an ack after terminal:read is withdrawn is refused with 1008", async () => {
  const info = await server.createTerminal(counter);
  const reader = await StreamClient.connect(server.url, info.id, {
    accessToken: LOSING_TERMINAL_READ,
    ack: false,
  });
  try {
    await reader.waitFor(
      () => reader.snapshots.length === 1 && reader.outputBytes > 0,
      "the snapshot and output",
    );
    withdrawTerminalRead();
    reader.ackAll();
    expect(await reader.waitForClose()).toMatchObject({ code: 1008, reason: "FORBIDDEN" });
  } finally {
    reader.close();
  }
});

test("terminal:read cannot send PTY input", async () => {
  const info = await server.createTerminal(sh("read x; echo GOT:$x; read y; echo AGAIN:$y"));
  const reader = await StreamClient.connect(server.url, info.id, {
    accessToken: TERMINAL_READ_ONLY,
  });
  try {
    await reader.waitFor(() => reader.snapshots.length === 1, "the snapshot");
    reader.type("evil\n");
    expect(await reader.waitForClose()).toMatchObject({ code: 1008, reason: "FORBIDDEN" });
  } finally {
    reader.close();
  }

  const owner = await server.attach(info.id);
  owner.type("good\n");
  await owner.waitForScreen("GOT:good");
  expect(owner.screen.join("\n")).not.toContain("GOT:evil");
});

test("terminal:read cannot resize the shared PTY", async () => {
  const info = await server.createTerminal(sh("while read x; do stty size; done"));
  const owner = await server.attach(info.id);
  const reader = await StreamClient.connect(server.url, info.id, {
    accessToken: TERMINAL_READ_ONLY,
  });
  try {
    await reader.waitFor(() => reader.snapshots.length === 1, "the reader snapshot");
    reader.resize({ cols: 120, rows: 40 });
    expect(await reader.waitForClose()).toMatchObject({ code: 1008, reason: "FORBIDDEN" });
    expect(owner.messages.some((message) => message.type === "resized")).toBe(false);
    expect(owner.terminal.cols).toBe(80);
  } finally {
    reader.close();
  }
});
