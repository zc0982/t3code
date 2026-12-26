import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { resolveManagedClaudeHomeLayout } from "../ClaudeManagedHome.ts";
import {
  ClaudeShadowHomeEntryConflictError,
  ClaudeShadowHomePathConflictError,
  ClaudeShadowHomePrivateEntrySymlinkError,
  materializeClaudeShadowHome,
  resolveClaudeContinuationKey,
  resolveClaudeHomeLayout,
} from "./ClaudeHomeLayout.ts";

const decodeClaudeSettingsValue = Schema.decodeSync(ClaudeSettings);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeClaudeSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly homeMode?: "direct" | "shadow";
  readonly binaryPath?: string;
}): ClaudeSettings => decodeClaudeSettingsValue(input);

const makeTempDir = Effect.fn("ClaudeHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("ClaudeHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("ClaudeHomeLayout", (it) => {
  describe("resolveClaudeHomeLayout & resolveManagedClaudeHomeLayout", () => {
    it.effect("uses direct mode for default claudeAgent and custom homePath", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = yield* makeTempDir("t3code-home-");
        const stateDir = yield* makeTempDir("t3code-state-");
        const customHome = yield* makeTempDir("t3code-claude-custom-");

        const defaultLayout = yield* resolveManagedClaudeHomeLayout(
          stateDir,
          ProviderInstanceId.make("claudeAgent"),
          decodeClaudeSettings({}),
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        expect(defaultLayout).toEqual({
          mode: "direct",
          sharedHomePath: path.join(home, ".claude"),
          effectiveHomePath: undefined,
        });

        const customLayout = yield* resolveManagedClaudeHomeLayout(
          stateDir,
          ProviderInstanceId.make("claudeAgent_work"),
          decodeClaudeSettings({ homePath: customHome }),
        ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
        expect(customLayout).toEqual({
          mode: "direct",
          sharedHomePath: path.resolve(customHome),
          effectiveHomePath: path.resolve(customHome),
        });
      }),
    );

    it.effect(
      "auto-assigns a shadow home only for non-default instances with homeMode shadow, even with host CLAUDE_CONFIG_DIR",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const home = yield* makeTempDir("t3code-home-");
          const stateDir = yield* makeTempDir("t3code-state-");
          const personalId = ProviderInstanceId.make("claudeAgent_personal");
          const workId = ProviderInstanceId.make("claudeAgent_work");
          const hostClaudeDir = path.join(home, ".claude-host");

          // Legacy upgraded non-default configs without homeMode default to direct mode.
          const legacyDirect = yield* resolveManagedClaudeHomeLayout(
            stateDir,
            personalId,
            decodeClaudeSettings({}),
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
          expect(legacyDirect).toEqual({
            mode: "direct",
            sharedHomePath: path.join(home, ".claude"),
            effectiveHomePath: undefined,
          });

          const autoLayout = yield* resolveManagedClaudeHomeLayout(
            stateDir,
            personalId,
            decodeClaudeSettings({ homeMode: "shadow" }),
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(autoLayout).toEqual({
            mode: "authOverlay",
            sharedHomePath: path.join(home, ".claude"),
            effectiveHomePath: path.join(stateDir, "providers", "claude", personalId, "shadow"),
          });

          // Host CLAUDE_CONFIG_DIR becomes the shared root, while each shadow account stays isolated.
          const hostEnvShadowA = yield* resolveManagedClaudeHomeLayout(
            stateDir,
            personalId,
            decodeClaudeSettings({ homeMode: "shadow" }),
            { hostEnvironment: { CLAUDE_CONFIG_DIR: hostClaudeDir } },
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
          const hostEnvShadowB = yield* resolveManagedClaudeHomeLayout(
            stateDir,
            workId,
            decodeClaudeSettings({ homeMode: "shadow" }),
            { hostEnvironment: { CLAUDE_CONFIG_DIR: hostClaudeDir } },
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(hostEnvShadowA).toEqual({
            mode: "authOverlay",
            sharedHomePath: hostClaudeDir,
            effectiveHomePath: path.join(stateDir, "providers", "claude", personalId, "shadow"),
          });
          expect(hostEnvShadowB).toEqual({
            mode: "authOverlay",
            sharedHomePath: hostClaudeDir,
            effectiveHomePath: path.join(stateDir, "providers", "claude", workId, "shadow"),
          });

          // Instance-owned CLAUDE_CONFIG_DIR stays direct even when homeMode is shadow.
          const instanceEnvOverride = yield* resolveManagedClaudeHomeLayout(
            stateDir,
            personalId,
            decodeClaudeSettings({ homeMode: "shadow" }),
            { instanceEnvironment: { CLAUDE_CONFIG_DIR: path.join(home, ".claude-env") } },
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(instanceEnvOverride).toEqual({
            mode: "direct",
            sharedHomePath: path.join(home, ".claude-env"),
            effectiveHomePath: path.join(home, ".claude-env"),
          });
        }),
    );

    it.effect("uses authOverlay when shadowHomePath is set", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-claude-shared-");
        const shadowRoot = yield* makeTempDir("t3code-claude-shadow-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveClaudeHomeLayout(
          decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );

        expect(layout).toEqual({
          mode: "authOverlay",
          sharedHomePath: path.resolve(sharedHome),
          effectiveHomePath: path.resolve(shadowHome),
        });
      }),
    );
  });

  describe("resolveClaudeContinuationKey", () => {
    it.effect.skipIf(!symlinksSupported)(
      "unifies default home, shadow home, and Orca-like projects-symlinked profiles onto the same key",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fileSystem.realPath(yield* makeTempDir("t3code-claude-keys-"));
          const defaultHome = path.join(root, ".claude");
          const shadowHome = path.join(root, "shadow");
          const orcaHome = path.join(root, "orca-profile", "home");
          const isolatedHome = path.join(root, "isolated");

          yield* fileSystem.makeDirectory(path.join(defaultHome, "projects"), { recursive: true });
          yield* fileSystem.makeDirectory(orcaHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(defaultHome, "projects"),
            path.join(orcaHome, "projects"),
          );
          yield* fileSystem.makeDirectory(path.join(isolatedHome, "projects"), {
            recursive: true,
          });

          const layout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: defaultHome, shadowHomePath: shadowHome }),
          );
          yield* materializeClaudeShadowHome(layout);

          const defaultKey = yield* resolveClaudeContinuationKey(defaultHome);
          const shadowKey = yield* resolveClaudeContinuationKey(shadowHome);
          const orcaKey = yield* resolveClaudeContinuationKey(orcaHome);
          const isolatedKey = yield* resolveClaudeContinuationKey(isolatedHome);

          expect(defaultKey).toBe(`claude:home:${defaultHome}`);
          expect(shadowKey).toBe(defaultKey);
          expect(orcaKey).toBe(defaultKey);
          expect(isolatedKey).toBe(`claude:home:${isolatedHome}`);
          expect(isolatedKey).not.toBe(defaultKey);
        }),
    );
  });

  describe("materializeClaudeShadowHome", () => {
    it.effect.skipIf(!symlinksSupported)(
      "shares skills, plugins, projects, settings.json, and CLAUDE.md while isolating private files and runtime dirs",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-claude-shared-");
          const shadowRoot = yield* makeTempDir("t3code-claude-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "settings.json"), '{"model":"sonnet"}\n');
          yield* writeTextFile(path.join(sharedHome, "CLAUDE.md"), "# User instructions\n");
          yield* writeTextFile(
            path.join(sharedHome, "skills", "my-skill", "SKILL.md"),
            "# skill\n",
          );
          yield* writeTextFile(path.join(sharedHome, ".credentials.json"), '{"shared":"secret"}\n');
          yield* writeTextFile(
            path.join(sharedHome, ".claude.json"),
            '{"oauthAccount":"shared"}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "stats-cache.json"), '{"shared":1}\n');
          yield* writeTextFile(
            path.join(sharedHome, "remote-settings.json"),
            '{"autoMode":"disabled"}\n',
          );
          yield* fileSystem.makeDirectory(path.join(sharedHome, "cache"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"), { recursive: true });

          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, ".credentials.json"), '{"shadow":"secret"}\n');
          yield* fileSystem.symlink(
            path.join(sharedHome, "stats-cache.json"),
            path.join(shadowHome, "stats-cache.json"),
          );
          yield* fileSystem.symlink(
            path.join(sharedHome, "remote-settings.json"),
            path.join(shadowHome, "remote-settings.json"),
          );

          const layout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeClaudeShadowHome(layout);
          yield* materializeClaudeShadowHome(layout);

          expect(yield* fileSystem.readLink(path.join(shadowHome, "settings.json"))).toBe(
            path.join(sharedHome, "settings.json"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "CLAUDE.md"))).toBe(
            path.join(sharedHome, "CLAUDE.md"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "projects"))).toBe(
            path.join(sharedHome, "projects"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "skills"))).toBe(
            path.join(sharedHome, "skills"),
          );
          expect(yield* fileSystem.exists(path.join(shadowHome, "stats-cache.json"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "remote-settings.json"))).toBe(
            false,
          );
          expect(yield* fileSystem.exists(path.join(shadowHome, "cache"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "sessions"))).toBe(false);
          expect(yield* fileSystem.readFileString(path.join(shadowHome, ".credentials.json"))).toBe(
            '{"shadow":"secret"}\n',
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "seeds .claude.json with safe UI/project flags while stripping credentials and leaving existing files intact",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* makeTempDir("t3code-claude-seed-");
          const sharedHome = path.join(home, ".claude");
          const shadowHome = path.join(home, "shadow");
          const sourceConfig = path.join(home, ".claude.json");

          yield* writeTextFile(
            sourceConfig,
            encodeUnknownJson({
              hasCompletedOnboarding: true,
              theme: "dark",
              preferredNotifChannel: "terminal_bell",
              userID: "user-123",
              oauthAccount: { emailAddress: "main@example.com", organizationUuid: "org-1" },
              claudeCodeFirstTokenDate: "2026-01-01",
              projects: {
                "/repo/a": {
                  hasTrustDialogAccepted: true,
                  allowedTools: ["Read"],
                  lastSessionId: "secret-session",
                },
              },
            }),
          );

          const layout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeClaudeShadowHome(layout, { seedAccountConfigFrom: sourceConfig });

          const shadowConfigPath = path.join(shadowHome, ".claude.json");
          const shadowStat = yield* fileSystem.stat(shadowConfigPath);
          expect(shadowStat.mode & 0o777).toBe(0o600);
          const seeded = decodeUnknownJson(yield* fileSystem.readFileString(shadowConfigPath));
          expect(seeded).toEqual({
            hasCompletedOnboarding: true,
            theme: "dark",
            preferredNotifChannel: "terminal_bell",
            projects: {
              "/repo/a": {
                hasTrustDialogAccepted: true,
                allowedTools: ["Read"],
              },
            },
          });

          // Subsequent materialization must never overwrite an existing shadow .claude.json.
          yield* writeTextFile(shadowConfigPath, '{"hasCompletedOnboarding":false,"custom":1}\n');
          yield* materializeClaudeShadowHome(layout, { seedAccountConfigFrom: sourceConfig });
          expect(yield* fileSystem.readFileString(shadowConfigPath)).toBe(
            '{"hasCompletedOnboarding":false,"custom":1}\n',
          );
        }),
    );

    it.effect(
      "rejects shadow homes pointing at or nested in either direction with the shared home before creating directories",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir("t3code-claude-nesting-");
          const sharedHome = path.join(root, "shared");

          const sameLayout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: sharedHome }),
          );
          expect(yield* materializeClaudeShadowHome(sameLayout).pipe(Effect.flip)).toBeInstanceOf(
            ClaudeShadowHomePathConflictError,
          );

          const nestedShadow = path.join(sharedHome, "nested", "shadow");
          const shadowInsideShared = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: nestedShadow }),
          );
          expect(
            yield* materializeClaudeShadowHome(shadowInsideShared).pipe(Effect.flip),
          ).toBeInstanceOf(ClaudeShadowHomePathConflictError);
          expect(yield* fileSystem.exists(sharedHome)).toBe(false);

          const nestedShared = path.join(root, "shadow", "inner-shared");
          const sharedInsideShadow = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({
              homePath: nestedShared,
              shadowHomePath: path.join(root, "shadow"),
            }),
          );
          expect(
            yield* materializeClaudeShadowHome(sharedInsideShadow).pipe(Effect.flip),
          ).toBeInstanceOf(ClaudeShadowHomePathConflictError);
          expect(yield* fileSystem.exists(path.join(root, "shadow"))).toBe(false);
        }),
    );

    it.effect(
      "falls back to Windows junctions and hard links when unprivileged symlinks fail with EPERM",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir("t3code-claude-win-fallback-");
          const sharedHome = path.join(root, "shared");
          const shadowHome = path.join(root, "shadow");
          yield* writeTextFile(path.join(sharedHome, "settings.json"), '{"model":"sonnet"}\n');

          const hardLinked: Array<{ from: string; to: string }> = [];
          const winFs: FileSystem.FileSystem = {
            ...realFs,
            symlink: (fromPath, toPath) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "symlink",
                  pathOrDescriptor: toPath,
                  cause: Object.assign(new Error(`EPERM: ${fromPath} -> ${toPath}`), {
                    code: "EPERM",
                  }),
                }),
              ),
            link: (fromPath, toPath) => {
              hardLinked.push({ from: fromPath, to: toPath });
              return realFs.link(fromPath, toPath);
            },
          };

          const layout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeClaudeShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, winFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          // Re-running must stay idempotent even when hard-linked files appear as NotSymlink.
          yield* materializeClaudeShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, winFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          expect(hardLinked).toEqual([
            {
              from: path.join(sharedHome, "settings.json"),
              to: path.join(shadowHome, "settings.json"),
            },
          ]);
          expect(yield* realFs.readFileString(path.join(shadowHome, "settings.json"))).toBe(
            '{"model":"sonnet"}\n',
          );
          expect(yield* realFs.readLink(path.join(shadowHome, "projects"))).toBe(
            path.join(sharedHome, "projects"),
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects non-symlink real files conflicting with shared entries",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-claude-shared-");
          const shadowHome = yield* makeTempDir("t3code-claude-shadow-");
          yield* writeTextFile(path.join(sharedHome, "settings.json"), '{"model":"sonnet"}\n');
          yield* writeTextFile(path.join(shadowHome, "settings.json"), '{"model":"haiku"}\n');

          const layout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          const error = yield* materializeClaudeShadowHome(layout).pipe(Effect.flip);
          expect(error).toBeInstanceOf(ClaudeShadowHomeEntryConflictError);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects symlinks placed at protected private credential files",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-claude-shared-");
          const shadowHome = yield* makeTempDir("t3code-claude-shadow-");
          yield* fileSystem.makeDirectory(sharedHome, { recursive: true });
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(sharedHome, ".credentials.json"), '{"shared":true}\n');
          yield* fileSystem.symlink(
            path.join(sharedHome, ".credentials.json"),
            path.join(shadowHome, ".credentials.json"),
          );

          const layout = yield* resolveClaudeHomeLayout(
            decodeClaudeSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          const error = yield* materializeClaudeShadowHome(layout).pipe(Effect.flip);
          expect(error).toBeInstanceOf(ClaudeShadowHomePrivateEntrySymlinkError);
        }),
    );
  });
});
