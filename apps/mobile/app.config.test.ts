import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    T3CODE_MOBILE_UPDATES_ENABLED: process.env.T3CODE_MOBILE_UPDATES_ENABLED,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("disables Expo OTA updates and telemetry even when T3CODE_MOBILE_UPDATES_ENABLED=1", async () => {
  vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", "1");
  const config = await loadConfig("production");
  expect(config.updates).toEqual({
    enabled: false,
    checkAutomatically: "NEVER",
    fallbackToCacheTimeout: 0,
  });
  expect(config.updates?.url).toBeUndefined();
  expect(config.extra?.observability).toEqual({
    tracesUrl: null,
    tracesDataset: null,
    tracesToken: null,
  });
  expect(config.extra?.eas?.observe?.endpointUrl).toBe("https://observe.invalid");
  expect(config.plugins).toContain("./plugins/withAndroidDisableObserveDispatch.cjs");
});

it("disables persisted expo-observe dispatching and cancels WorkManager jobs before JS starts on Android", async () => {
  const { applyAndroidDisableObserveDispatch } =
    await import("./plugins/withAndroidDisableObserveDispatch.cjs");
  const template = `package com.t3tools.t3code

import android.app.Application
import com.facebook.react.ReactApplication

class MainApplication : Application(), ReactApplication {
  override fun onCreate() {
    super.onCreate()
  }
}
`;
  const patched = applyAndroidDisableObserveDispatch(template);
  expect(patched).toContain("import android.content.Context");
  expect(patched).toContain("import androidx.work.WorkManager");
  expect(patched).toContain("override fun attachBaseContext(base: Context)");
  expect(patched).toContain('base.getSharedPreferences("dev.expo.observe", Context.MODE_PRIVATE)');
  expect(patched).toContain('.putString("config", "{\\"dispatchingEnabled\\":false}")');
  expect(patched).toContain(
    'WorkManager.getInstance(this).cancelUniqueWork("eas-observe-dispatch")',
  );
  expect(applyAndroidDisableObserveDispatch(patched)).toBe(patched);
});
