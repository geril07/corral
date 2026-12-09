import { describe, expect, test } from "vite-plus/test";
import {
  CAPABILITY_SUBPROTOCOL,
  capabilityFromProtocols,
  capabilityProtocols,
  checkProtocolVersion,
  isCapabilityToken,
  parseOfferedCapability,
  PROTOCOL_VERSION,
  protocolUrl,
} from "./handshake.ts";

describe("protocol version in the URL", () => {
  test("a URL built by protocolUrl passes the server check", () => {
    const url = new URL(protocolUrl("ws://127.0.0.1:4000", "/terminals/a%2Fb"));
    expect(url.pathname).toBe("/terminals/a%2Fb");
    expect(checkProtocolVersion(url)).toBeNull();
  });

  test("the integrated contract has a version distinct from both branches", () => {
    expect(PROTOCOL_VERSION).toBe(29);
    for (const version of [23, 26, 27])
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

  test("the capability is never put in the URL", () => {
    const url = protocolUrl("ws://127.0.0.1:4000", "/rpc");
    expect(url).toBe(`ws://127.0.0.1:4000/rpc?protocol=${PROTOCOL_VERSION}`);
  });
});

describe("capability subprotocol", () => {
  test("offers a marker followed by the token", () => {
    expect(capabilityProtocols("secret")).toEqual([CAPABILITY_SUBPROTOCOL, "secret"]);
    expect(capabilityFromProtocols(capabilityProtocols("secret"))).toBe("secret");
  });

  test("a missing marker or a marker without a token yields no capability", () => {
    expect(capabilityFromProtocols([])).toBeUndefined();
    expect(capabilityFromProtocols(["secret"])).toBeUndefined();
    expect(capabilityFromProtocols([CAPABILITY_SUBPROTOCOL])).toBeUndefined();
  });

  test("a marker without a token is still an offered capability, unlike a missing marker", () => {
    expect(parseOfferedCapability([])).toEqual({ hasMarker: false, token: undefined });
    expect(parseOfferedCapability(["secret"])).toEqual({ hasMarker: false, token: undefined });
    expect(parseOfferedCapability([CAPABILITY_SUBPROTOCOL])).toEqual({
      hasMarker: true,
      token: undefined,
    });
    expect(parseOfferedCapability([CAPABILITY_SUBPROTOCOL, "secret"])).toEqual({
      hasMarker: true,
      token: "secret",
    });
  });

  test("an empty capability is refused instead of opening an unauthenticated socket", () => {
    expect(() => capabilityProtocols("")).toThrow("server capability is empty");
  });

  test("a capability that is not an HTTP token is refused before WebSocket can throw", () => {
    expect(isCapabilityToken("abc_DEF-123")).toBe(true);
    expect(isCapabilityToken("bad token")).toBe(false);
    expect(isCapabilityToken("line\nbreak")).toBe(false);
    expect(isCapabilityToken("token\n")).toBe(false);
    expect(() => capabilityProtocols("bad token")).toThrow("not a valid WebSocket token");
  });
});
