import { describe, expect, test } from "vite-plus/test";
import { selectBootstrapMode, takePairingCodeFromHash } from "./remote-bootstrap.ts";

describe("takePairingCodeFromHash", () => {
  test("extracts and trims a pairing code and normalizes hash to #/", () => {
    expect(takePairingCodeFromHash("#/pair?code=%20ABCD-1234-EFGH%20")).toEqual({
      code: "ABCD-1234-EFGH",
      hash: "#/",
    });
  });

  test("matches /pair case-insensitively", () => {
    expect(takePairingCodeFromHash("#/PAIR?code=WXYZ-9999-1111")).toEqual({
      code: "WXYZ-9999-1111",
      hash: "#/",
    });
  });

  test("ignores non-pair routes and leaves hash untouched", () => {
    expect(takePairingCodeFromHash("#/tasks/123?code=ABCD-1234-EFGH")).toEqual({
      hash: "#/tasks/123?code=ABCD-1234-EFGH",
    });
  });

  test("returns undefined code when code parameter is blank", () => {
    expect(takePairingCodeFromHash("#/pair?code=%20%20")).toEqual({
      code: undefined,
      hash: "#/",
    });
  });
});

describe("selectBootstrapMode", () => {
  test("uses capability mode when desktop bridge is present", () => {
    expect(
      selectBootstrapMode({
        hasBridge: true,
        search: "",
        hash: "#/pair?code=ABCD-1234-EFGH",
        hasStoredTarget: false,
      }),
    ).toBe("capability");
  });

  test("uses capability mode when ?server= or #...?capability= is present", () => {
    expect(
      selectBootstrapMode({
        hasBridge: false,
        search: "?server=ws://127.0.0.1:4321",
        hash: "#/",
        hasStoredTarget: false,
      }),
    ).toBe("capability");

    expect(
      selectBootstrapMode({
        hasBridge: false,
        search: "",
        hash: "#/?capability=abc123",
        hasStoredTarget: false,
      }),
    ).toBe("capability");
  });

  test("uses capability mode when a stored target exists and hash is not #/pair?code=...", () => {
    expect(
      selectBootstrapMode({
        hasBridge: false,
        search: "",
        hash: "#/settings",
        hasStoredTarget: true,
      }),
    ).toBe("capability");
  });

  test("uses remote mode for #/pair?code=... even when a stored target exists", () => {
    expect(
      selectBootstrapMode({
        hasBridge: false,
        search: "",
        hash: "#/pair?code=ABCD-1234-EFGH",
        hasStoredTarget: true,
      }),
    ).toBe("remote");
  });

  test("uses remote mode for same-origin browser with no stored target", () => {
    expect(
      selectBootstrapMode({
        hasBridge: false,
        search: "",
        hash: "#/",
        hasStoredTarget: false,
      }),
    ).toBe("remote");
  });
});
