import { describe, expect, test } from "vite-plus/test";
import {
  ACCESS_TOKEN_SUBPROTOCOL,
  accessTokenFromProtocols,
  accessTokenProtocols,
  checkProtocolVersion,
  isAccessToken,
  parseOfferedAccessToken,
  parseOfferedCredential,
  PROTOCOL_VERSION,
  protocolUrl,
  TICKET_SUBPROTOCOL,
  ticketProtocols,
} from "./handshake.ts";

describe("protocol version in the URL", () => {
  test("a URL built by protocolUrl passes the server check", () => {
    const url = new URL(protocolUrl("ws://127.0.0.1:4000", "/terminals/a%2Fb"));
    expect(url.pathname).toBe("/terminals/a%2Fb");
    expect(checkProtocolVersion(url)).toBeNull();
  });

  test("the integrated contract has a version distinct from both branches", () => {
    expect(PROTOCOL_VERSION).toBe(49);
    for (const version of [
      23, 26, 27, 29, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48,
    ])
      expect(checkProtocolVersion(new URL(`ws://h/rpc?protocol=${version}`))).toEqual({
        serverProtocolVersion: PROTOCOL_VERSION,
      });
  });

  test("another or missing version is rejected with the server's version", () => {
    for (const query of [`?protocol=${PROTOCOL_VERSION + 1}`, ""]) {
      expect(checkProtocolVersion(new URL(`ws://h/rpc${query}`))).toEqual({
        serverProtocolVersion: PROTOCOL_VERSION,
      });
    }
  });

  test("the access token is never put in the URL", () => {
    const url = protocolUrl("ws://127.0.0.1:4000", "/rpc");
    expect(url).toBe(`ws://127.0.0.1:4000/rpc?protocol=${PROTOCOL_VERSION}`);
  });
});

describe("access-token subprotocol", () => {
  test("offers a marker followed by the token", () => {
    expect(accessTokenProtocols("secret")).toEqual([ACCESS_TOKEN_SUBPROTOCOL, "secret"]);
    expect(ACCESS_TOKEN_SUBPROTOCOL).toBe("corral.access-token");
    expect(accessTokenFromProtocols(accessTokenProtocols("secret"))).toBe("secret");
  });

  test("a missing marker or a marker without a token yields no access token", () => {
    expect(accessTokenFromProtocols([])).toBeUndefined();
    expect(accessTokenFromProtocols(["secret"])).toBeUndefined();
    expect(accessTokenFromProtocols([ACCESS_TOKEN_SUBPROTOCOL])).toBeUndefined();
  });

  test("a marker without a token is still an offered access token, unlike a missing marker", () => {
    expect(parseOfferedAccessToken([])).toEqual({ hasMarker: false, token: undefined });
    expect(parseOfferedAccessToken(["secret"])).toEqual({ hasMarker: false, token: undefined });
    expect(parseOfferedAccessToken([ACCESS_TOKEN_SUBPROTOCOL])).toEqual({
      hasMarker: true,
      token: undefined,
    });
    expect(parseOfferedAccessToken([ACCESS_TOKEN_SUBPROTOCOL, "secret"])).toEqual({
      hasMarker: true,
      token: "secret",
    });
  });

  test("an empty access token is refused instead of opening an unauthenticated socket", () => {
    expect(() => accessTokenProtocols("")).toThrow("server access token is empty");
  });

  test("an access token that is not an HTTP token is refused before WebSocket can throw", () => {
    expect(isAccessToken("abc_DEF-123")).toBe(true);
    expect(isAccessToken("bad token")).toBe(false);
    expect(isAccessToken("line\nbreak")).toBe(false);
    expect(isAccessToken("token\n")).toBe(false);
    expect(() => accessTokenProtocols("bad token")).toThrow("not a valid WebSocket token");
  });
});

describe("ticket subprotocol", () => {
  test("offers the ticket marker followed by the ticket", () => {
    expect(ticketProtocols("ticket-value")).toEqual([TICKET_SUBPROTOCOL, "ticket-value"]);
    expect(TICKET_SUBPROTOCOL).toBe("corral.ticket");
  });

  test("an empty or non-token ticket is refused before WebSocket can throw", () => {
    expect(() => ticketProtocols("")).toThrow("pairing ticket is empty");
    expect(() => ticketProtocols("bad ticket")).toThrow("not a valid WebSocket token");
  });
});

describe("offered credential", () => {
  test("recognizes an access-token marker and keeps its token", () => {
    expect(parseOfferedCredential(accessTokenProtocols("secret"))).toEqual({
      kind: "access-token",
      hasMarker: true,
      token: "secret",
    });
  });

  test("recognizes a ticket marker and keeps its token", () => {
    expect(parseOfferedCredential(ticketProtocols("ticket-value"))).toEqual({
      kind: "ticket",
      hasMarker: true,
      token: "ticket-value",
    });
  });

  test("a marker without a token still names its kind", () => {
    expect(parseOfferedCredential([ACCESS_TOKEN_SUBPROTOCOL])).toEqual({
      kind: "access-token",
      hasMarker: true,
      token: undefined,
    });
    expect(parseOfferedCredential([TICKET_SUBPROTOCOL])).toEqual({
      kind: "ticket",
      hasMarker: true,
      token: undefined,
    });
  });

  test("no marker is a credential of no kind", () => {
    expect(parseOfferedCredential([])).toEqual({
      kind: null,
      hasMarker: false,
      token: undefined,
    });
    expect(parseOfferedCredential(["secret"])).toEqual({
      kind: null,
      hasMarker: false,
      token: undefined,
    });
  });

  test("an access-token marker wins over a ticket marker, as the older path did", () => {
    expect(
      parseOfferedCredential([
        TICKET_SUBPROTOCOL,
        "ticket-value",
        ACCESS_TOKEN_SUBPROTOCOL,
        "secret",
      ]),
    ).toEqual({ kind: "access-token", hasMarker: true, token: "secret" });
  });
});
