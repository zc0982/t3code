import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClaudeCredentialService from "./ClaudeCredentialService.ts";
import * as MacosKeychain from "./MacosKeychain.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const encoder = new TextEncoder();

function encodeJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function encodeCompactJson(value: unknown): string {
  return JSON.stringify(value);
}

function decodeJsonRecord(bytes: Uint8Array): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

function fromHexBytes(hex: string): Uint8Array {
  const result = Hex.decode(hex);
  if (result._tag !== "Success") {
    throw new Error(`Invalid hex payload: ${hex}`);
  }
  return result.success;
}

function formatKeychainMetadata(service: string, account: string): string {
  return `keychain: "/Users/test/Library/Keychains/login.keychain-db"\n    "acct"<blob>="${account}"\n    "svce"<blob>="${service}"`;
}

function extractErrorDetail(cause: unknown): string {
  return String(cause);
}

interface SecurityInvocation {
  readonly args: ReadonlyArray<string>;
}

interface KeychainStoreInvocation {
  readonly op: "write" | "delete";
  readonly service: string;
  readonly account: string;
  readonly rawValue?: string;
}

function makeCredentialTestHarness(options: {
  readonly homeDir: string;
  readonly baseDir: string;
  readonly platform?: NodeJS.Platform;
  readonly hostEnvironment?: NodeJS.ProcessEnv;
  readonly serverSettings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
  readonly liveInstances?: ReadonlyArray<ProviderInstance>;
  readonly initialKeychain?: ReadonlyMap<string, { account: string; value: string }>;
  readonly failKeychainFindOnService?: string;
  readonly failKeychainWriteOnService?: string;
  readonly failKeychainDeleteOnService?: string;
}) {
  const keychain = new Map(options.initialKeychain ?? []);
  const securityCalls: Array<SecurityInvocation> = [];
  const keychainStoreCalls: Array<KeychainStoreInvocation> = [];
  const adoptCalls: Array<ProviderInstanceId> = [];

  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command) || command.command !== "security") {
      return Effect.die(
        `Unexpected command spawned in ClaudeCredentialService test: ${String(command)}`,
      );
    }
    const args = command.args.map(String);
    securityCalls.push({ args });
    const subcommand = args[0];

    let stdoutText = "";
    let exitCode = 0;

    if (subcommand === "find-generic-password") {
      const sIndex = args.indexOf("-s");
      const aIndex = args.indexOf("-a");
      const service = sIndex >= 0 ? args[sIndex + 1] : undefined;
      const account = aIndex >= 0 ? args[aIndex + 1] : undefined;
      if (service && options.failKeychainFindOnService === service) {
        exitCode = 1;
      } else {
        const found = service ? keychain.get(service) : undefined;
        if (!found || (account !== undefined && found.account !== account)) {
          exitCode = 44;
        } else {
          stdoutText = args.includes("-w")
            ? found.value
            : formatKeychainMetadata(service!, found.account);
        }
      }
    } else if (subcommand === "add-generic-password") {
      const sIndex = args.indexOf("-s");
      const aIndex = args.indexOf("-a");
      const xIndex = args.indexOf("-X");
      const service = sIndex >= 0 ? args[sIndex + 1] : undefined;
      const account = aIndex >= 0 ? args[aIndex + 1] : undefined;
      const hexValue = xIndex >= 0 ? args[xIndex + 1] : undefined;
      if (!service || !account || !hexValue) {
        exitCode = 1;
      } else {
        const decoded = new TextDecoder().decode(fromHexBytes(hexValue));
        keychain.set(service, { account, value: decoded });
      }
    } else {
      exitCode = 1;
    }

    const handleExitCode = Effect.succeed(ChildProcessSpawner.ExitCode(exitCode));
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(99_001),
        exitCode: handleExitCode,
        exitStatus: Effect.map(handleExitCode, (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: stdoutText.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdoutText)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });

  const keychainStoreLayer = Layer.succeed(MacosKeychain.MacosKeychainStore, {
    writeGenericPassword: ({ service, account, bytes }) =>
      Effect.suspend(() => {
        const rawValue = new TextDecoder().decode(bytes);
        keychainStoreCalls.push({ op: "write", service, account, rawValue });
        if (options.failKeychainWriteOnService === service) {
          return Effect.fail(
            new MacosKeychain.MacosKeychainError({
              operation: "write",
              status: -25299,
              detail: "Injected Keychain write failure.",
            }),
          );
        }
        keychain.set(service, { account, value: rawValue });
        return Effect.void;
      }),
    deleteGenericPassword: ({ service, account }) =>
      Effect.suspend(() => {
        keychainStoreCalls.push({ op: "delete", service, account });
        if (options.failKeychainDeleteOnService === service) {
          return Effect.fail(
            new MacosKeychain.MacosKeychainError({
              operation: "delete",
              status: -25293,
              detail: "Injected Keychain delete failure.",
            }),
          );
        }
        const existing = keychain.get(service);
        if (existing?.account === account) {
          keychain.delete(service);
        }
        return Effect.void;
      }),
  });

  const liveById = new Map(
    (options.liveInstances ?? []).map((instance) => [instance.instanceId, instance] as const),
  );

  const registryLayer = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: (instanceId) => Effect.succeed(liveById.get(instanceId)),
    listInstances: Effect.succeed(options.liveInstances ?? []),
  });

  const authLayer = Layer.mock(ProviderAuthService.ProviderAuthService)({
    adoptCredentials: ({ instanceId, update }) =>
      Effect.sync(() => {
        adoptCalls.push(instanceId);
      }).pipe(
        Effect.andThen(update),
        Effect.as({
          instanceId,
          phase: "idle" as const,
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          message: null,
        }),
      ),
  });

  const serviceLayer = ClaudeCredentialService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), options.baseDir),
        ServerSettings.ServerSettingsService.layerTest(options.serverSettings ?? {}),
        ManagedPolicy.layerTest(options.policy),
        registryLayer,
        authLayer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        keychainStoreLayer,
        Layer.succeed(HostProcess.HomeDirectory, options.homeDir),
        Layer.succeed(HostProcess.Platform, options.platform ?? "darwin"),
        Layer.succeed(HostProcess.Environment, options.hostEnvironment ?? {}),
      ),
    ),
  );

  return {
    serviceLayer,
    keychain,
    securityCalls,
    keychainStoreCalls,
    adoptCalls,
  };
}

function makeFakeClaudeInstance(
  instanceId: ProviderInstanceId,
  events: Array<string>,
  extra?: { readonly claudeRuntime?: ProviderInstance["claudeRuntime"] },
): ProviderInstance {
  return {
    instanceId,
    driverKind: ProviderDriverKind.make("claudeAgent"),
    displayName: instanceId,
    enabled: true,
    continuationIdentity: {
      driverKind: ProviderDriverKind.make("claudeAgent"),
      continuationKey: instanceId,
    },
    ...(extra?.claudeRuntime ? { claudeRuntime: extra.claudeRuntime } : {}),
    auth: {
      invalidate: Effect.sync(() => {
        events.push(`auth-invalidate:${instanceId}`);
      }),
      subscribe: () => Stream.empty,
      start: () => Effect.die("unused"),
      complete: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
      logout: () => Effect.die("unused"),
    },
    snapshot: {
      resolveMaintenance: () => Effect.die("unused"),
      getSnapshot: Effect.die("unused"),
      refresh: Effect.sync(() => {
        events.push(`snapshot-refresh:${instanceId}`);
        return {} as ServerProvider;
      }),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    get orchestrationAdapter(): never {
      throw new Error("unused");
    },
    get textGeneration(): never {
      throw new Error("unused");
    },
  };
}

function sha256Prefix8(input: string) {
  return Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const raw = yield* digest.digest(Digest.sha256, encoder.encode(input));
    return Hex.encode(raw).slice(0, 8);
  });
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ClaudeCredentialService", (it) => {
  it.effect(
    "scans default, Orca, T3 shadow, custom, and extraConfigDir accounts with zero secrets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-scan-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const stateDir = path.join(baseDir, "userdata");

        const defaultDir = path.join(homeDir, ".claude");
        const defaultProjects = path.join(defaultDir, "projects");
        const orcaHome = path.join(
          homeDir,
          "Library",
          "Application Support",
          "orca",
          "claude-profiles",
          "prof-12345678",
          "home",
        );
        const shadowDir = path.join(stateDir, "providers", "claude", "claude-shadow", "shadow");
        const customDir = path.join(homeDir, ".claude-custom");
        const extraDir = path.join(root, "external-claude");

        for (const dir of [defaultProjects, orcaHome, shadowDir, customDir, extraDir]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        // Orca and T3 shadow share ~/.claude/projects; customDir keeps an isolated projects folder.
        yield* fs.symlink(defaultProjects, path.join(orcaHome, "projects"));
        yield* fs.symlink(defaultProjects, path.join(shadowDir, "projects"));
        yield* fs.makeDirectory(path.join(customDir, "projects"), { recursive: true });

        yield* fs.writeFileString(
          path.join(homeDir, ".claude.json"),
          encodeJson({
            oauthAccount: {
              emailAddress: "default@example.com",
              displayName: "Default User",
              organizationUuid: "org-default",
              organizationName: "Default Org",
              seatTier: "max",
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(orcaHome, ".claude.json"),
          encodeJson({
            oauthAccount: {
              emailAddress: "orca@example.com",
              fullName: "Orca Account",
              organizationUuid: "org-orca",
              organizationName: "Orca Org",
              billingType: "pro",
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(shadowDir, ".claude.json"),
          encodeJson({
            oauthAccount: {
              emailAddress: "shadow@example.com",
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(customDir, ".claude.json"),
          encodeJson({
            oauthAccount: {
              emailAddress: "custom@example.com",
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(extraDir, ".claude.json"),
          encodeJson({
            oauthAccount: {
              emailAddress: "extra@example.com",
            },
          }),
        );

        const orcaService = `Claude Code-credentials-${yield* sha256Prefix8(orcaHome)}`;
        const extraService = `Claude Code-credentials-${yield* sha256Prefix8(extraDir)}`;

        const keychain = new Map([
          [
            "Claude Code-credentials",
            {
              account: "tester",
              value: encodeCompactJson({
                claudeAiOauth: {
                  accessToken: "sk-ant-oat-secret-default",
                  refreshToken: "rt-default",
                },
              }),
            },
          ],
          [
            orcaService,
            {
              account: "tester",
              value: encodeCompactJson({
                claudeAiOauth: { accessToken: "sk-ant-oat-secret-orca", refreshToken: "rt-orca" },
              }),
            },
          ],
          [
            extraService,
            {
              account: "tester",
              value: encodeCompactJson({
                claudeAiOauth: { accessToken: "sk-ant-oat-secret-extra", refreshToken: "rt-extra" },
              }),
            },
          ],
        ]);

        const harness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          initialKeychain: keychain,
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [ProviderInstanceId.make("claude-shadow")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homeMode: "shadow" },
              },
              [ProviderInstanceId.make("claude-custom")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: customDir },
              },
            },
          },
        });

        const result = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.scanCredentials({ extraConfigDir: extraDir });
        }).pipe(Effect.provide(harness.serviceLayer));

        const serialized = JSON.stringify(result);
        assert.notInclude(serialized, "sk-ant-oat-secret");
        assert.notInclude(serialized, "refreshToken");
        assert.notInclude(serialized, "rt-default");

        assert.equal(result.accounts.length, 5);
        // Verify deterministic priority ordering: default -> orca -> t3Shadow -> custom
        assert.deepStrictEqual(
          result.accounts.map((a) => a.source),
          ["default", "orca", "t3Shadow", "custom", "custom"],
        );

        const defaultEntry = result.accounts.find((a) => a.configDir === defaultDir)!;
        assert.equal(defaultEntry.email, "default@example.com");
        assert.equal(defaultEntry.planTier, "max");
        assert.isTrue(defaultEntry.hasCredential);
        assert.isTrue(defaultEntry.sharesDefaultProjects);
        assert.deepStrictEqual(defaultEntry.matchedInstanceIds, [
          ProviderInstanceId.make("claudeAgent"),
        ]);

        const orcaEntry = result.accounts.find((a) => a.configDir === orcaHome)!;
        assert.equal(orcaEntry.source, "orca");
        assert.equal(orcaEntry.displayName, "Orca Account");
        assert.equal(orcaEntry.planTier, "pro");
        assert.isTrue(orcaEntry.hasCredential);
        assert.isTrue(orcaEntry.sharesDefaultProjects);
        assert.deepStrictEqual(orcaEntry.matchedInstanceIds, []);

        const shadowEntry = result.accounts.find((a) => a.configDir === shadowDir)!;
        assert.equal(shadowEntry.source, "t3Shadow");
        assert.isFalse(shadowEntry.hasCredential);
        assert.deepStrictEqual(shadowEntry.matchedInstanceIds, [
          ProviderInstanceId.make("claude-shadow"),
        ]);

        const customEntry = result.accounts.find((a) => a.configDir === customDir)!;
        assert.isFalse(customEntry.sharesDefaultProjects);
        assert.deepStrictEqual(customEntry.matchedInstanceIds, [
          ProviderInstanceId.make("claude-custom"),
        ]);

        const extraEntry = result.accounts.find((a) => a.configDir === extraDir)!;
        assert.equal(extraEntry.email, "extra@example.com");
        assert.isTrue(extraEntry.hasCredential);
      }),
  );

  it.effect(
    "adopts credentials on macOS Keychain cleanly without security -i, preserving mcpOAuth & projects and writing backups",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-adopt-mac-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const stateDir = path.join(baseDir, "userdata");

        const targetInstanceId = ProviderInstanceId.make("claude-work");
        const targetShadowDir = path.join(
          stateDir,
          "providers",
          "claude",
          targetInstanceId,
          "shadow",
        );
        const sourceOrcaDir = path.join(
          homeDir,
          "Library",
          "Application Support",
          "orca",
          "claude-profiles",
          "work-0001",
          "home",
        );
        const defaultDir = path.join(homeDir, ".claude");
        yield* fs.makeDirectory(defaultDir, { recursive: true });
        yield* fs.makeDirectory(sourceOrcaDir, { recursive: true });
        yield* fs.makeDirectory(targetShadowDir, { recursive: true });

        yield* fs.writeFileString(
          path.join(sourceOrcaDir, ".claude.json"),
          encodeJson({
            oauthAccount: { emailAddress: "work@example.com", organizationUuid: "org-work" },
            userID: "user-work-1",
            claudeCodeFirstTokenDate: "2026-05-01T00:00:00Z",
            projects: { "/src/only": { hasTrustDialogAccepted: true } },
          }),
        );
        yield* fs.writeFileString(
          path.join(targetShadowDir, ".claude.json"),
          encodeJson({
            oauthAccount: { emailAddress: "old@example.com" },
            userID: "old-user",
            projects: { "/target/repo": { hasTrustDialogAccepted: true } },
            mcpServers: { localMcp: { command: "echo" } },
            apiCreditLinkStatusCache: { stale: true },
            metricsStatusCacheByPrincipal: { stale: true },
            orgModelDefaultCache: { stale: true },
          }),
        );

        const sourceService = `Claude Code-credentials-${yield* sha256Prefix8(sourceOrcaDir)}`;
        const targetService = `Claude Code-credentials-${yield* sha256Prefix8(targetShadowDir)}`;
        const hexSourcePayload = Hex.encode(
          encoder.encode(
            encodeCompactJson({
              claudeAiOauth: { accessToken: "new-access", refreshToken: "new-refresh" },
              mcpOAuth: { sourceOnlyServer: { accessToken: "should-not-copy" } },
            }),
          ),
        );
        const existingTargetPayload = encodeCompactJson({
          claudeAiOauth: { accessToken: "old-access", refreshToken: "old-refresh" },
          mcpOAuth: { keptTargetServer: { accessToken: "keep-target-mcp" } },
        });

        const events: Array<string> = [];
        const harness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [makeFakeClaudeInstance(targetInstanceId, events)],
          initialKeychain: new Map([
            [sourceService, { account: "tester", value: hexSourcePayload }],
            [targetService, { account: "tester", value: existingTargetPayload }],
          ]),
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homeMode: "shadow" },
              },
            },
          },
        });

        const adopted = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId,
            sourceConfigDir: sourceOrcaDir,
          });
        }).pipe(Effect.provide(harness.serviceLayer));

        assert.equal(adopted.instanceId, targetInstanceId);
        assert.equal(adopted.email, "work@example.com");
        assert.isTrue(adopted.backedUp);
        assert.deepStrictEqual(harness.adoptCalls, [targetInstanceId]);
        assert.isEmpty(harness.securityCalls.filter((c) => c.args[0] === "dump-keychain"));

        assert.isEmpty(harness.securityCalls.filter((c) => c.args[0] === "add-generic-password"));
        for (const call of harness.securityCalls) {
          assert.notInclude(call.args, "-X");
          for (const arg of call.args) {
            assert.notInclude(arg, "new-access");
            assert.notInclude(arg, "new-refresh");
            assert.notInclude(arg, hexSourcePayload);
          }
        }
        assert.isAtLeast(harness.keychainStoreCalls.filter((c) => c.op === "write").length, 2);

        const backupKeychainEntry = Array.from(harness.keychain.entries()).find(([service]) =>
          service.startsWith(`${targetService}-t3-backup-`),
        );
        assert.isDefined(backupKeychainEntry);
        assert.equal(backupKeychainEntry![1].value, existingTargetPayload);

        const updatedTargetKeychain = parseJsonRecord(harness.keychain.get(targetService)!.value);
        assert.deepStrictEqual(updatedTargetKeychain.claudeAiOauth, {
          accessToken: "new-access",
          refreshToken: "new-refresh",
        });
        assert.deepStrictEqual(updatedTargetKeychain.mcpOAuth, {
          keptTargetServer: { accessToken: "keep-target-mcp" },
        });

        const shadowEntries = yield* fs.readDirectory(targetShadowDir);
        const backupFileName = shadowEntries.find((name) =>
          name.startsWith(".claude.json.t3-backup-"),
        );
        assert.isDefined(backupFileName);
        const backupStat = yield* fs.stat(path.join(targetShadowDir, backupFileName!));
        assert.equal(backupStat.mode & 0o777, 0o600);

        const targetJsonPath = path.join(targetShadowDir, ".claude.json");
        const targetJsonStat = yield* fs.stat(targetJsonPath);
        assert.equal(targetJsonStat.mode & 0o777, 0o600);
        const updatedAccountJson = decodeJsonRecord(yield* fs.readFile(targetJsonPath));
        assert.deepStrictEqual(updatedAccountJson.oauthAccount, {
          emailAddress: "work@example.com",
          organizationUuid: "org-work",
        });
        assert.equal(updatedAccountJson.userID, "user-work-1");
        assert.equal(updatedAccountJson.claudeCodeFirstTokenDate, "2026-05-01T00:00:00Z");
        assert.deepStrictEqual(updatedAccountJson.projects, {
          "/target/repo": { hasTrustDialogAccepted: true },
        });
        assert.deepStrictEqual(updatedAccountJson.mcpServers, {
          localMcp: { command: "echo" },
        });
        assert.isUndefined(updatedAccountJson.apiCreditLinkStatusCache);
        assert.isUndefined(updatedAccountJson.metricsStatusCacheByPrincipal);
        assert.isUndefined(updatedAccountJson.orgModelDefaultCache);

        assert.include(events, `auth-invalidate:${targetInstanceId}`);
        assert.include(events, `snapshot-refresh:${targetInstanceId}`);
      }),
  );

  it.effect(
    "adopts credentials on Linux by merging .credentials.json with mode 0600 and backing up",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-adopt-linux-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");

        const targetInstanceId = ProviderInstanceId.make("claudeAgent");
        const defaultDir = path.join(homeDir, ".claude");
        const sourceDir = path.join(homeDir, ".claude-second");
        yield* fs.makeDirectory(defaultDir, { recursive: true });
        yield* fs.makeDirectory(sourceDir, { recursive: true });

        yield* fs.writeFileString(
          path.join(sourceDir, ".credentials.json"),
          encodeCompactJson({
            claudeAiOauth: { accessToken: "linux-new" },
          }),
        );
        yield* fs.writeFileString(
          path.join(sourceDir, ".claude.json"),
          encodeJson({ oauthAccount: { emailAddress: "linux-second@example.com" } }),
        );
        yield* fs.writeFileString(
          path.join(defaultDir, ".credentials.json"),
          encodeCompactJson({
            claudeAiOauth: { accessToken: "linux-old" },
            mcpOAuth: { targetMcp: { token: "keep-linux-mcp" } },
          }),
        );

        const events: Array<string> = [];
        const harness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetInstanceId, events)],
          serverSettings: DEFAULT_SERVER_SETTINGS,
        });

        const adopted = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(harness.serviceLayer));

        assert.equal(adopted.email, "linux-second@example.com");
        assert.isTrue(adopted.backedUp);
        assert.deepStrictEqual(harness.securityCalls, []);

        const credPath = path.join(defaultDir, ".credentials.json");
        const credStat = yield* fs.stat(credPath);
        assert.equal(credStat.mode & 0o777, 0o600);
        const updatedCred = parseJsonRecord(yield* fs.readFileString(credPath));
        assert.deepStrictEqual(updatedCred.claudeAiOauth, { accessToken: "linux-new" });
        assert.deepStrictEqual(updatedCred.mcpOAuth, { targetMcp: { token: "keep-linux-mcp" } });

        const entries = yield* fs.readDirectory(defaultDir);
        assert.isDefined(entries.find((name) => name.startsWith(".credentials.json.t3-backup-")));
        const defaultAccountJson = parseJsonRecord(
          yield* fs.readFileString(path.join(homeDir, ".claude.json")),
        );
        assert.deepStrictEqual(defaultAccountJson.oauthAccount, {
          emailAddress: "linux-second@example.com",
        });
      }),
  );

  it.effect(
    "rejects adoption under ManagedPolicy locks, external API auth, or identical config directory",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-guards-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const sourceDir = path.join(homeDir, ".claude-src");
        const targetInstanceId = ProviderInstanceId.make("claude-target");
        yield* fs.makeDirectory(path.join(homeDir, ".claude"), { recursive: true });
        yield* fs.makeDirectory(sourceDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(sourceDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: { accessToken: "tok" } }),
        );

        // 1. Locked CLAUDE_CONFIG_DIR -> locks config.homePath and config.shadowHomePath
        const lockedPolicyHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetInstanceId, [])],
          policy: {
            schemaVersion: 1,
            organization: "Corp",
            limits: {
              providers: {
                instances: {
                  [ProviderDriverKind.make("claudeAgent")]: {
                    locked: true,
                    environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/opt/claude-home" }],
                  },
                },
              },
            },
          },
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homeMode: "shadow" },
              },
            },
          },
        });
        const lockedExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(lockedPolicyHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(lockedExit));
        if (Exit.isFailure(lockedExit)) {
          assert.include(extractErrorDetail(lockedExit.cause), "organization's policy");
        }

        // 2. External API auth configured via instance environment
        const apiAuthHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetInstanceId, [])],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: {},
                environment: [
                  {
                    name: ProviderInstanceEnvironmentVariableName.make("ANTHROPIC_API_KEY"),
                    value: "sk-ant-api-override",
                    sensitive: true,
                  },
                ],
              },
            },
          },
        });
        const apiAuthExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(apiAuthHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(apiAuthExit));
        if (Exit.isFailure(apiAuthExit)) {
          assert.include(extractErrorDetail(apiAuthExit.cause), "custom API endpoint or API key");
        }

        // 3. Same directory guard
        const sameDirHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetInstanceId, [])],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: sourceDir },
              },
            },
          },
        });
        const sameDirExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(sameDirHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(sameDirExit));
        if (Exit.isFailure(sameDirExit)) {
          assert.include(extractErrorDetail(sameDirExit.cause), "already uses the selected");
        }
      }),
  );

  it.effect(
    "never passes Keychain secrets via CLI args and preserves mcpOAuth on MCP-only targets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-mcp-only-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const targetId = ProviderInstanceId.make("claude-target");
        const targetDir = path.join(homeDir, ".claude-target");
        const sourceDir = path.join(homeDir, ".claude-source");
        yield* fs.makeDirectory(path.join(homeDir, ".claude"), { recursive: true });
        yield* fs.makeDirectory(targetDir, { recursive: true });
        yield* fs.makeDirectory(sourceDir, { recursive: true });

        const sentinelSecret = "sk-ant-oat-sentinel-never-in-argv";
        const sentinelHex = Hex.encode(encoder.encode(sentinelSecret));
        yield* fs.writeFileString(
          path.join(sourceDir, ".claude.json"),
          encodeJson({ oauthAccount: { emailAddress: "sentinel@example.com" } }),
        );

        const sourceService = `Claude Code-credentials-${yield* sha256Prefix8(sourceDir)}`;
        const targetService = `Claude Code-credentials-${yield* sha256Prefix8(targetDir)}`;
        const harness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          initialKeychain: new Map([
            [
              sourceService,
              {
                account: "tester",
                value: encodeCompactJson({
                  claudeAiOauth: { accessToken: sentinelSecret, refreshToken: "rt-sentinel" },
                }),
              },
            ],
            [
              targetService,
              {
                account: "tester",
                value: encodeCompactJson({
                  mcpOAuth: { keptServer: { accessToken: "mcp-keep" } },
                }),
              },
            ],
          ]),
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: targetDir, homeMode: "direct" },
              },
            },
          },
        });

        const adopted = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(harness.serviceLayer));

        assert.isTrue(adopted.backedUp);
        const serializedCalls = JSON.stringify(harness.securityCalls);
        assert.notInclude(serializedCalls, "add-generic-password");
        assert.notInclude(serializedCalls, sentinelSecret);
        assert.notInclude(serializedCalls, sentinelHex);
        const updated = parseJsonRecord(harness.keychain.get(targetService)!.value);
        assert.deepStrictEqual(updated.mcpOAuth, { keptServer: { accessToken: "mcp-keep" } });
        assert.deepStrictEqual(updated.claudeAiOauth, {
          accessToken: sentinelSecret,
          refreshToken: "rt-sentinel",
        });

        // Linux file backend also preserves mcpOAuth on MCP-only target
        const linuxTargetDir = path.join(homeDir, ".claude-linux-target");
        const linuxSourceDir = path.join(homeDir, ".claude-linux-source");
        yield* fs.makeDirectory(linuxTargetDir, { recursive: true });
        yield* fs.makeDirectory(linuxSourceDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(linuxTargetDir, ".credentials.json"),
          encodeCompactJson({ mcpOAuth: { keptLinux: { accessToken: "mcp-linux" } } }),
        );
        yield* fs.writeFileString(
          path.join(linuxSourceDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: { accessToken: "linux-token" } }),
        );
        yield* fs.writeFileString(
          path.join(linuxSourceDir, ".claude.json"),
          encodeJson({ oauthAccount: { emailAddress: "linux@example.com" } }),
        );
        const linuxHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: linuxTargetDir, homeMode: "direct" },
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: linuxSourceDir,
          });
        }).pipe(Effect.provide(linuxHarness.serviceLayer));
        const linuxCred = parseJsonRecord(
          yield* fs.readFileString(path.join(linuxTargetDir, ".credentials.json")),
        );
        assert.deepStrictEqual(linuxCred.mcpOAuth, { keptLinux: { accessToken: "mcp-linux" } });
        assert.deepStrictEqual(linuxCred.claudeAiOauth, { accessToken: "linux-token" });
      }),
  );

  it.effect(
    "rejects empty source OAuth, unreadable target Keychain, and corrupt target files before stopping sessions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-reject-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const defaultDir = path.join(homeDir, ".claude");
        const sourceDir = path.join(homeDir, ".claude-src");
        const targetId = ProviderInstanceId.make("claude-target");
        const targetDir = path.join(homeDir, ".claude-target");
        yield* fs.makeDirectory(defaultDir, { recursive: true });
        yield* fs.makeDirectory(sourceDir, { recursive: true });
        yield* fs.makeDirectory(targetDir, { recursive: true });

        // 1. Source with empty claudeAiOauth object is rejected before stopping sessions
        yield* fs.writeFileString(
          path.join(sourceDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: {} }),
        );
        const emptySourceHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: targetDir, homeMode: "direct" },
              },
            },
          },
        });
        const emptyExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(emptySourceHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(emptyExit));
        assert.deepStrictEqual(emptySourceHarness.adoptCalls, []);

        // Fix source for subsequent target rejection tests
        yield* fs.writeFileString(
          path.join(sourceDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: { accessToken: "valid-src-tok" } }),
        );

        // 2. Corrupt target .credentials.json is rejected before stopping sessions
        yield* fs.writeFileString(path.join(targetDir, ".credentials.json"), "{corrupt-json");
        const corruptHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: targetDir, homeMode: "direct" },
              },
            },
          },
        });
        const corruptExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(corruptHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(corruptExit));
        assert.deepStrictEqual(corruptHarness.adoptCalls, []);
        yield* fs.remove(path.join(targetDir, ".credentials.json"));

        // 3. Unreadable target Keychain entry on macOS is rejected before stopping sessions
        const targetService = `Claude Code-credentials-${yield* sha256Prefix8(targetDir)}`;
        const unreadableKeychainHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          failKeychainFindOnService: targetService,
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: targetDir, homeMode: "direct" },
              },
            },
          },
        });
        const unreadableExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(unreadableKeychainHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(unreadableExit));
        assert.deepStrictEqual(unreadableKeychainHarness.adoptCalls, []);
        assert.isEmpty(unreadableKeychainHarness.keychainStoreCalls);
      }),
  );

  it.effect(
    "rolls back Phase 1 Keychain writes on Phase 2 failure and keeps distinct consecutive backups",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-rollback-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const defaultDir = path.join(homeDir, ".claude");
        const sourceDir = path.join(homeDir, ".claude-src");
        const targetId = ProviderInstanceId.make("claudeAgent");
        yield* fs.makeDirectory(defaultDir, { recursive: true });
        yield* fs.makeDirectory(sourceDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(sourceDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: { accessToken: "new-rollback-test" } }),
        );
        yield* fs.writeFileString(
          path.join(sourceDir, ".claude.json"),
          encodeJson({ oauthAccount: { emailAddress: "new@example.com" } }),
        );
        const accountFile = path.join(homeDir, ".claude.json");
        yield* fs.writeFileString(
          accountFile,
          encodeJson({ oauthAccount: { emailAddress: "prev@example.com" } }),
        );

        const sourceService = `Claude Code-credentials-${yield* sha256Prefix8(sourceDir)}`;
        const sourcePayload = encodeCompactJson({
          claudeAiOauth: { accessToken: "new-rollback-test" },
        });
        const previousTargetPayload = encodeCompactJson({
          claudeAiOauth: { accessToken: "prev-target-token" },
        });

        // Case A: replacing an existing Keychain entry restores the previous Keychain value on Phase 2 failure
        const replaceHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          initialKeychain: new Map([
            [sourceService, { account: "tester", value: sourcePayload }],
            ["Claude Code-credentials", { account: "tester", value: previousTargetPayload }],
          ]),
          serverSettings: DEFAULT_SERVER_SETTINGS,
        });
        yield* fs.chmod(homeDir, 0o555);
        const replaceExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(
          Effect.provide(replaceHarness.serviceLayer),
          Effect.exit,
          Effect.ensuring(fs.chmod(homeDir, 0o755).pipe(Effect.ignore)),
        );
        assert.isTrue(Exit.isFailure(replaceExit));
        assert.equal(
          replaceHarness.keychain.get("Claude Code-credentials")?.value,
          previousTargetPayload,
        );

        // Case B: creating a brand new Keychain entry deletes it on Phase 2 failure
        const createHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          initialKeychain: new Map([[sourceService, { account: "tester", value: sourcePayload }]]),
          serverSettings: DEFAULT_SERVER_SETTINGS,
        });
        yield* fs.chmod(homeDir, 0o555);
        const createExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(
          Effect.provide(createHarness.serviceLayer),
          Effect.exit,
          Effect.ensuring(fs.chmod(homeDir, 0o755).pipe(Effect.ignore)),
        );
        assert.isTrue(Exit.isFailure(createExit));
        assert.isUndefined(createHarness.keychain.get("Claude Code-credentials"));

        // Case C: two consecutive adoptions produce two distinct Keychain backup entries
        const secondSourceDir = path.join(homeDir, ".claude-src-2");
        yield* fs.makeDirectory(secondSourceDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(secondSourceDir, ".claude.json"),
          encodeJson({ oauthAccount: { emailAddress: "two@example.com" } }),
        );
        const secondSourceService = `Claude Code-credentials-${yield* sha256Prefix8(secondSourceDir)}`;
        const consecutiveHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [makeFakeClaudeInstance(targetId, [])],
          initialKeychain: new Map([
            [sourceService, { account: "tester", value: sourcePayload }],
            [
              secondSourceService,
              {
                account: "tester",
                value: encodeCompactJson({ claudeAiOauth: { accessToken: "second-token" } }),
              },
            ],
            ["Claude Code-credentials", { account: "tester", value: previousTargetPayload }],
          ]),
          serverSettings: DEFAULT_SERVER_SETTINGS,
        });
        yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
          yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: secondSourceDir,
          });
        }).pipe(Effect.provide(consecutiveHarness.serviceLayer));

        const backupEntries = Array.from(consecutiveHarness.keychain.keys()).filter((k) =>
          k.startsWith("Claude Code-credentials-t3-backup-"),
        );
        assert.equal(backupEntries.length, 2);
      }),
  );

  it.effect(
    "uses liveInstance.claudeRuntime, clears remote-settings.json, updates file/Keychain backends cleanly, and blocks symlinked policy targets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cred-extra-" }),
        );
        const homeDir = path.join(root, "home");
        const baseDir = path.join(root, "t3");
        const defaultDir = path.join(homeDir, ".claude");
        const sourceDir = path.join(homeDir, ".claude-src");
        const secretRuntimeDir = path.join(root, "secret-env-claude-home");
        yield* fs.makeDirectory(defaultDir, { recursive: true });
        yield* fs.makeDirectory(sourceDir, { recursive: true });
        yield* fs.makeDirectory(secretRuntimeDir, { recursive: true });

        yield* fs.writeFileString(
          path.join(sourceDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: { accessToken: "runtime-tok" } }),
        );
        yield* fs.writeFileString(
          path.join(sourceDir, ".claude.json"),
          encodeJson({ oauthAccount: { emailAddress: "runtime@example.com" } }),
        );
        yield* fs.writeFileString(
          path.join(secretRuntimeDir, "remote-settings.json"),
          encodeJson({ stalePolicy: true }),
        );
        // Simulate macOS file-only target (.credentials.json exists, Keychain missing)
        yield* fs.writeFileString(
          path.join(secretRuntimeDir, ".credentials.json"),
          encodeCompactJson({
            claudeAiOauth: { accessToken: "old-file-only" },
            mcpOAuth: { fileMcp: { token: "keep-file-mcp" } },
          }),
        );

        const targetId = ProviderInstanceId.make("claude-secret-env");
        const secretRuntimeAccountPath = path.join(secretRuntimeDir, ".claude.json");
        const secretRuntimeInstance = makeFakeClaudeInstance(targetId, [], {
          claudeRuntime: {
            layout: {
              mode: "direct",
              sharedHomePath: defaultDir,
              effectiveHomePath: secretRuntimeDir,
            },
            configDir: secretRuntimeDir,
            canonicalConfigDir: secretRuntimeDir,
            isDefaultHome: false,
            accountConfigPath: secretRuntimeAccountPath,
            canonicalAccountConfigPath: secretRuntimeAccountPath,
            keychainService: `Claude Code-credentials-${yield* sha256Prefix8(secretRuntimeDir)}`,
            usesExternalApiAuth: false,
            prepareHome: Effect.void,
          },
        });
        const fileOnlyHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [secretRuntimeInstance],
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [targetId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homeMode: "direct" },
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: targetId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(fileOnlyHarness.serviceLayer));

        // File-only target on macOS writes .credentials.json without writing Keychain and deletes remote-settings.json
        assert.isEmpty(fileOnlyHarness.keychainStoreCalls);
        assert.isFalse(yield* fs.exists(path.join(secretRuntimeDir, "remote-settings.json")));
        const updatedFile = parseJsonRecord(
          yield* fs.readFileString(path.join(secretRuntimeDir, ".credentials.json")),
        );
        assert.deepStrictEqual(updatedFile.claudeAiOauth, { accessToken: "runtime-tok" });
        assert.deepStrictEqual(updatedFile.mcpOAuth, { fileMcp: { token: "keep-file-mcp" } });
        const runtimeAccount = parseJsonRecord(yield* fs.readFileString(secretRuntimeAccountPath));
        assert.deepStrictEqual(runtimeAccount.oauthAccount, {
          emailAddress: "runtime@example.com",
        });

        // macOS target with BOTH Keychain and .credentials.json updates BOTH backends
        const bothDir = path.join(homeDir, ".claude-both");
        yield* fs.makeDirectory(bothDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(bothDir, ".credentials.json"),
          encodeCompactJson({ claudeAiOauth: { accessToken: "old-both-file" } }),
        );
        const bothService = `Claude Code-credentials-${yield* sha256Prefix8(bothDir)}`;
        const bothId = ProviderInstanceId.make("claude-both");
        const bothHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "darwin",
          hostEnvironment: { USER: "tester" },
          liveInstances: [makeFakeClaudeInstance(bothId, [])],
          initialKeychain: new Map([
            [
              bothService,
              {
                account: "tester",
                value: encodeCompactJson({ claudeAiOauth: { accessToken: "old-both-kc" } }),
              },
            ],
          ]),
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [bothId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: bothDir, homeMode: "direct" },
              },
            },
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: bothId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(bothHarness.serviceLayer));
        assert.deepStrictEqual(
          parseJsonRecord(bothHarness.keychain.get(bothService)!.value).claudeAiOauth,
          {
            accessToken: "runtime-tok",
          },
        );
        assert.deepStrictEqual(
          parseJsonRecord(yield* fs.readFileString(path.join(bothDir, ".credentials.json")))
            .claudeAiOauth,
          { accessToken: "runtime-tok" },
        );

        // Symlinked alias sharing a policy-locked Claude instance blocks adoption
        const lockedDir = path.join(homeDir, ".claude-locked-real");
        const aliasDir = path.join(homeDir, ".claude-locked-alias");
        yield* fs.makeDirectory(lockedDir, { recursive: true });
        yield* fs.symlink(lockedDir, aliasDir);
        const lockedId = ProviderInstanceId.make("claude-locked");
        const aliasId = ProviderInstanceId.make("claude-alias");
        const policyAliasHarness = makeCredentialTestHarness({
          homeDir,
          baseDir,
          platform: "linux",
          liveInstances: [
            makeFakeClaudeInstance(lockedId, []),
            makeFakeClaudeInstance(aliasId, []),
          ],
          policy: {
            schemaVersion: 1,
            organization: "Corp",
            settings: {
              "providerInstances.claude-locked": {
                value: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                  config: { homePath: lockedDir, homeMode: "direct" },
                },
                locked: true,
              },
            },
          },
          serverSettings: {
            providerInstances: {
              ...DEFAULT_SERVER_SETTINGS.providerInstances,
              [lockedId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: lockedDir, homeMode: "direct" },
              },
              [aliasId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                config: { homePath: aliasDir, homeMode: "direct" },
              },
            },
          },
        });
        const aliasExit = yield* Effect.gen(function* () {
          const service = yield* ClaudeCredentialService.ClaudeCredentialService;
          return yield* service.adoptCredential({
            targetInstanceId: aliasId,
            sourceConfigDir: sourceDir,
          });
        }).pipe(Effect.provide(policyAliasHarness.serviceLayer), Effect.exit);
        assert.isTrue(Exit.isFailure(aliasExit));
        if (Exit.isFailure(aliasExit)) {
          assert.include(extractErrorDetail(aliasExit.cause), "organization's policy");
        }
      }),
  );
});
