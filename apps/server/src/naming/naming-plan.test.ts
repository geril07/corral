import type { LaunchProfile, NamingSettings } from "@corral/protocol/config";
import { defaultNamingSettings } from "@corral/protocol/config";
import { homedir } from "node:os";
import { expect, test, vi } from "vite-plus/test";
import { namingPlan, type NamingSettingsSource } from "./naming.ts";

const profile: LaunchProfile = {
  id: "gateway",
  name: "Claude via gateway",
  agent: "claude",
  model: "claude-sonnet-4-5",
  provider: null,
  env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "TOKEN" }],
  revision: "0123456789ab",
};

const settings = (overrides: Partial<NamingSettings> = {}): NamingSettings => ({
  ...defaultNamingSettings(),
  ...overrides,
});

const source = (naming: NamingSettings, profiles: LaunchProfile[] = []): NamingSettingsSource => ({
  settings: () => naming,
  profiles: () => profiles,
});

test("empty naming runs nothing", () => {
  expect(namingPlan(source(settings()), { generatedSlug: false })).toBeUndefined();
});

test("a profile supplies agent, model and environment; the section's model wins", () => {
  expect(
    namingPlan(
      source(
        settings({
          profile: { value: "gateway", source: "global" },
          model: { value: "claude-haiku-4-5", source: "global" },
          timeoutSeconds: { value: 3, source: "global" },
        }),
        [profile],
      ),
      { generatedSlug: true },
    ),
  ).toMatchObject({
    launch: { kind: "claude", model: "claude-haiku-4-5", provider: null },
    command: "claude",
    env: profile.env,
    profileId: "gateway",
    home: homedir(),
    timeoutMs: 3000,
    generatedSlug: true,
  });
});

test("a profile's secretRef and the source's home travel with the plan", () => {
  const secret = "stored-secret";
  const withSecret: LaunchProfile = {
    ...profile,
    env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", secretRef: "work-token" }],
  };
  const plan = namingPlan(
    {
      ...source(settings({ profile: { value: "gateway", source: "global" } }), [withSecret]),
      secrets: () => ({ get: () => secret, sha256: () => undefined }),
      home: () => "/home/tester",
    },
    { generatedSlug: false },
  );

  expect(plan?.env).toEqual([{ targetName: "ANTHROPIC_AUTH_TOKEN", secretRef: "work-token" }]);
  expect(plan?.secrets.get("work-token")).toBe(secret);
  expect(plan?.home).toBe("/home/tester");
});

test("a source that knows the configured command carries it into the plan", () => {
  const withCommand: NamingSettingsSource = {
    ...source(settings({ agent: { value: "pi", source: "global" } })),
    command: (kind) => `/opt/${kind}/bin/${kind}`,
  };
  expect(namingPlan(withCommand, { generatedSlug: false })?.command).toBe("/opt/pi/bin/pi");
});

test("an agent alone runs with the default timeout and no model", () => {
  expect(
    namingPlan(source(settings({ agent: { value: "pi", source: "global" } })), {
      generatedSlug: false,
    }),
  ).toMatchObject({
    launch: { kind: "pi", model: null, provider: null },
    env: [],
    profileId: null,
    timeoutMs: 8000,
  });
});

test("a profile the config no longer has runs nothing and says why", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  expect(
    namingPlan(source(settings({ profile: { value: "gone", source: "global" } })), {
      generatedSlug: false,
    }),
  ).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("no usable launch profile: gone"));
  warn.mockRestore();
});

test("opencode is refused, since it cannot run without saving a session", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  expect(
    namingPlan(source(settings({ agent: { value: "opencode", source: "global" } })), {
      generatedSlug: false,
    }),
  ).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("opencode cannot run"));
  warn.mockRestore();
});
