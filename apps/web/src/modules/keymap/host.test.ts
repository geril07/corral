import { afterEach, expect, test, vi } from "vite-plus/test";
import { detectKeymapHost } from "./host.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("the Electron bridge means desktop, even on a touch screen", () => {
  vi.stubGlobal("window", {
    corral: {},
    matchMedia: () => ({ matches: true }),
  });

  expect(detectKeymapHost()).toBe("desktop");
});

test("a coarse pointer without hover is a touch device", () => {
  vi.stubGlobal("window", {
    matchMedia: (query: string) => ({ matches: query === "(hover: none) and (pointer: coarse)" }),
  });

  expect(detectKeymapHost()).toBe("touch");
});

test("a hybrid touch laptop with a fine pointer stays a desktop browser", () => {
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });

  expect(detectKeymapHost()).toBe("browser");
});

test("no window or no matchMedia is a desktop browser", () => {
  expect(detectKeymapHost()).toBe("browser");

  vi.stubGlobal("window", {});
  expect(detectKeymapHost()).toBe("browser");
});
