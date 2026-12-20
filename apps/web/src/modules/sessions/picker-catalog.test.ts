import type { ModelPolicy } from "@corral/protocol/models";
import { describe, expect, test } from "vite-plus/test";
import type { ModelCatalogState } from "../settings/index.ts";
import {
  catalogReady,
  catalogRowsDisabled,
  catalogUsable,
  menuStateFor,
  syntheticCurrentRowDetail,
} from "./picker-catalog.ts";

const EMPTY_POLICY: ModelPolicy = {
  mode: "all",
  allow: [],
  deny: [],
  favorites: [],
  providerOrder: [],
  modelOrder: [],
};

function catalogState(
  status: "ready" | "partial" | "stale" | "error" | "unsupported",
  models: { provider: string | null; id: string; name: string }[] = [],
  message?: string,
): ModelCatalogState {
  return {
    catalog: {
      status,
      fetchedAt: 0,
      message: message ?? null,
      models,
    },
    loading: false,
    refreshing: false,
    disconnected: false,
    known: false,
    refresh: () => undefined,
  };
}

describe("picker-catalog", () => {
  test("disables cached rows consistently on both stale and error catalog states", () => {
    const cached = [{ provider: "openai", id: "gpt-5", name: "GPT-5" }];
    for (const status of ["stale", "error"] as const) {
      const state = catalogState(status, cached, `Catalog ${status}`);
      const menu = menuStateFor(state, EMPTY_POLICY, true, undefined, false, () => undefined);
      expect(catalogRowsDisabled(state)).toBe(true);
      expect(menu.catalogRowsDisabled).toBe(true);
      expect(catalogReady(state)).toBe(false);
      expect(menu.catalogReady).toBe(false);
      expect(catalogUsable(state)).toBe(false);
      expect(menu.catalogUsable).toBe(false);
      expect(menu.pickerStatus).toBe(`Catalog ${status}`);
      expect(menu.pickerRetry).toBeTypeOf("function");
    }
  });

  test("marks ready and partial catalogs usable and leaves rows enabled", () => {
    const cached = [{ provider: "openai", id: "gpt-5", name: "GPT-5" }];
    for (const status of ["ready", "partial"] as const) {
      const state = catalogState(status, cached);
      const menu = menuStateFor(state, EMPTY_POLICY, true, undefined, false, () => undefined);
      expect(catalogRowsDisabled(state)).toBe(false);
      expect(menu.catalogRowsDisabled).toBe(false);
      expect(catalogReady(state)).toBe(true);
      expect(catalogUsable(state)).toBe(true);
      expect(menu.models).toHaveLength(1);
    }
  });

  test("produces consistent synthetic current-row detail copy", () => {
    expect(syntheticCurrentRowDetail({ inCatalog: true })).toBe("Current · hidden by filter");
    expect(syntheticCurrentRowDetail({ inCatalog: false, unconfirmed: true })).toBe(
      "Current · not confirmed",
    );
    expect(syntheticCurrentRowDetail({ inCatalog: false, configuredDefault: true })).toBe(
      "Configured default",
    );
    expect(syntheticCurrentRowDetail({ inCatalog: false })).toBe("Current");
  });
});
