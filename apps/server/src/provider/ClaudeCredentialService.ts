import * as NodeOS from "node:os";

import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderSetupError,
  type ClaudeAdoptCredentialInput,
  type ClaudeAdoptCredentialResult,
  type ClaudeCredentialSource,
  type ClaudeScanCredentialsInput,
  type ClaudeScanCredentialsResult,
  type ClaudeScannedAccount,
} from "@t3tools/contracts/providerSetup";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveManagedClaudeHomeLayout } from "./ClaudeManagedHome.ts";
import {
  atomicWritePrivateFile0600,
  materializeClaudeShadowHome,
  resolveCanonicalPath,
  writePrivateFileExclusive0600,
} from "./Drivers/ClaudeHomeLayout.ts";
import { hasExternalClaudeApiAuth, readClaudeSettingsEnv } from "./Drivers/ClaudeSkills.ts";
import * as MacosKeychain from "./MacosKeychain.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_KEYCHAIN_SERVICE = "Claude Code-credentials";
const KEYCHAIN_SERVICE_PREFIX = "Claude Code-credentials-";
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

const ACCOUNT_SCOPED_CLAUDE_JSON_KEYS = [
  "userID",
  "claudeCodeFirstTokenDate",
  "groveConfigCache",
  "groveChoiceSeenAt",
  "passesEligibilityCache",
  "mcpNeedsAuthNoticed",
] as const;

const STALE_ACCOUNT_CLAUDE_JSON_KEYS = [
  "apiCreditLinkStatusCache",
  "metricsStatusCacheByPrincipal",
  "orgModelDefaultCache",
] as const;

interface CandidateDirectory {
  readonly configDir: string;
  readonly source: ClaudeCredentialSource;
  readonly label: string;
  readonly isDefault: boolean;
}

interface ParsedAccountMetadata {
  readonly email: string | null;
  readonly displayName: string | null;
  readonly orgId: string | null;
  readonly orgName: string | null;
  readonly planTier: string | null;
}

interface DecodedJsonRecord {
  readonly bytes: Uint8Array;
  readonly parsed: Record<string, unknown>;
}

type StoredJsonState =
  | { readonly status: "missing" }
  | {
      readonly status: "ok";
      readonly bytes: Uint8Array;
      readonly parsed: Record<string, unknown>;
    }
  | { readonly status: "invalid" }
  | { readonly status: "unreadable" };

interface ResolvedClaudeInstanceDescriptor {
  readonly instanceId: ProviderInstanceId;
  readonly effectiveDir: string;
  readonly canonicalDir: string;
  readonly isDefault: boolean;
  readonly accountConfigPath: string;
  readonly canonicalAccountConfigPath: string;
  readonly keychainService: string | undefined;
  readonly bindingKey: string | undefined;
  readonly liveInstance: ProviderInstance | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePlainJsonRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function encodePrettyJson(data: Record<string, unknown>): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function encodeCompactJsonBytes(data: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(data));
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePlainJsonOrHexRecord(rawOutput: string): DecodedJsonRecord | null {
  const trimmed = rawOutput.replace(/[\r\n]+$/g, "");
  if (trimmed.length === 0) return null;
  const direct = parsePlainJsonRecord(trimmed);
  if (direct) {
    return { bytes: new TextEncoder().encode(trimmed), parsed: direct };
  }
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    try {
      const decoded = Hex.decode(trimmed);
      if (decoded._tag !== "Success") return null;
      const decodedBytes = decoded.success;
      const parsed = parsePlainJsonRecord(new TextDecoder().decode(decodedBytes));
      if (parsed) {
        return { bytes: decodedBytes, parsed };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function hasValidClaudeOauth(parsed: Record<string, unknown>): boolean {
  if (!isPlainRecord(parsed.claudeAiOauth)) return false;
  return (
    nonEmptyString(parsed.claudeAiOauth.accessToken) !== null ||
    nonEmptyString(parsed.claudeAiOauth.refreshToken) !== null
  );
}

function parseSourceCredentialPayload(rawOutput: string): DecodedJsonRecord | null {
  const decoded = parsePlainJsonOrHexRecord(rawOutput);
  if (!decoded || !hasValidClaudeOauth(decoded.parsed)) return null;
  return decoded;
}

function parseKeychainAccount(output: string): string | undefined {
  const acctMatch = /^\s*"acct"<blob>="([^"]*)"/m.exec(output);
  return acctMatch?.[1] || undefined;
}

function formatBackupStamp(now: DateTime.DateTime, nonce: string): string {
  const isoStamp = DateTime.formatIso(now)
    .replace(/[-:]/g, "")
    .replace(/\.(\d+)Z$/, "$1Z")
    .replace("T", "-");
  return `${isoStamp}-${nonce}`;
}

function sourcePriority(source: ClaudeCredentialSource): number {
  switch (source) {
    case "default":
      return 0;
    case "orca":
      return 1;
    case "t3Shadow":
      return 2;
    case "custom":
      return 3;
  }
}

export class ClaudeCredentialService extends Context.Service<
  ClaudeCredentialService,
  {
    readonly scanCredentials: (
      input: ClaudeScanCredentialsInput,
    ) => Effect.Effect<ClaudeScanCredentialsResult, ProviderSetupError>;
    readonly adoptCredential: (
      input: ClaudeAdoptCredentialInput,
    ) => Effect.Effect<ClaudeAdoptCredentialResult, ProviderSetupError>;
  }
>()("t3/provider/ClaudeCredentialService") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const injectedKeychainStore = yield* MacosKeychain.MacosKeychainStore;
  const liveKeychainStore =
    injectedKeychainStore === undefined ? yield* MacosKeychain.makeLive : undefined;
  const macosKeychainStore = injectedKeychainStore ?? liveKeychainStore;

  const defaultClaudeDir = path.resolve(path.join(homeDirectory, ".claude"));
  const defaultAccountConfigPath = path.join(homeDirectory, ".claude.json");

  const defaultKeychainAccount = (): string => {
    try {
      const username = NodeOS.userInfo().username.trim();
      if (username.length > 0) return username;
    } catch {}
    return hostEnvironment.USER?.trim() || hostEnvironment.LOGNAME?.trim() || "claude";
  };

  const claudeKeychainServiceForDir = Effect.fnUntraced(function* (configDir: string) {
    const raw = yield* digest.digest(Digest.sha256, new TextEncoder().encode(configDir));
    return `${KEYCHAIN_SERVICE_PREFIX}${Hex.encode(raw).slice(0, 8)}`;
  });

  const safeRealPath = (targetPath: string) =>
    fileSystem.realPath(targetPath).pipe(Effect.orElseSucceed(() => undefined));

  const isDirectory = (targetPath: string) =>
    fileSystem.stat(targetPath).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );

  const readStoredJsonFile = (filePath: string): Effect.Effect<StoredJsonState> =>
    fileSystem.readFileString(filePath).pipe(
      Effect.map((raw): StoredJsonState => {
        const parsed = parsePlainJsonRecord(raw);
        if (!parsed) return { status: "invalid" };
        return {
          status: "ok",
          bytes: new TextEncoder().encode(raw),
          parsed,
        };
      }),
      Effect.catchTags({
        PlatformError: (error): Effect.Effect<StoredJsonState> =>
          error.reason._tag === "NotFound"
            ? Effect.succeed({ status: "missing" })
            : Effect.succeed({ status: "unreadable" }),
      }),
    );

  const readAccountMetadata = Effect.fnUntraced(function* (
    accountConfigPath: string,
  ): Effect.fn.Return<ParsedAccountMetadata> {
    const state = yield* readStoredJsonFile(accountConfigPath);
    const parsed = state.status === "ok" ? state.parsed : undefined;
    const oauthAccount = parsed && isPlainRecord(parsed.oauthAccount) ? parsed.oauthAccount : null;
    if (!oauthAccount) {
      return {
        email: null,
        displayName: null,
        orgId: null,
        orgName: null,
        planTier: null,
      };
    }
    return {
      email: nonEmptyString(oauthAccount.emailAddress),
      displayName:
        nonEmptyString(oauthAccount.displayName) ?? nonEmptyString(oauthAccount.fullName),
      orgId: nonEmptyString(oauthAccount.organizationUuid),
      orgName: nonEmptyString(oauthAccount.organizationName),
      planTier: nonEmptyString(oauthAccount.seatTier) ?? nonEmptyString(oauthAccount.billingType),
    };
  });

  const readSourceCredentialsFilePayload = (configDir: string) =>
    fileSystem.readFileString(path.join(configDir, ".credentials.json")).pipe(
      Effect.map((raw) => parseSourceCredentialPayload(raw)),
      Effect.orElseSucceed(() => null),
    );

  const readTargetCredentialsFileState = (configDir: string): Effect.Effect<StoredJsonState> =>
    fileSystem.readFileString(path.join(configDir, ".credentials.json")).pipe(
      Effect.map((raw): StoredJsonState => {
        const decoded = parsePlainJsonOrHexRecord(raw);
        if (!decoded) return { status: "invalid" };
        return { status: "ok", bytes: new TextEncoder().encode(raw), parsed: decoded.parsed };
      }),
      Effect.catchTags({
        PlatformError: (error): Effect.Effect<StoredJsonState> =>
          error.reason._tag === "NotFound"
            ? Effect.succeed({ status: "missing" })
            : Effect.succeed({ status: "unreadable" }),
      }),
    );

  type SecurityCommandResult =
    | { readonly status: "ok"; readonly stdout: string }
    | { readonly status: "notFound" }
    | { readonly status: "error" };

  // Never propagate subprocess error causes here because `-w` paths handle Keychain data.
  const runSecurityCommand = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
  ): Effect.fn.Return<SecurityCommandResult> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make("security", [...args]));
        const [stdout, _stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            Stream.runDrain(handle.stderr),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (exitCode === 0) return { status: "ok", stdout } as const;
        if (exitCode === 44) return { status: "notFound" } as const;
        return { status: "error" } as const;
      }),
    ).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ({ status: "error" }) as const),
    );
  });

  type KeychainLookupResult =
    | { readonly status: "found"; readonly account: string | undefined }
    | { readonly status: "notFound" }
    | { readonly status: "error" };

  // Metadata-only lookup (`security find-generic-password -s <service>`) runs in milliseconds
  // without dumping every system certificate or prompting ACL reads for `-w`.
  const lookupMacosKeychainEntry = Effect.fn("ClaudeCredentialService.lookupMacosKeychainEntry")(
    function* (service: string): Effect.fn.Return<KeychainLookupResult> {
      if (hostPlatform !== "darwin") return { status: "notFound" };
      const result = yield* runSecurityCommand(["find-generic-password", "-s", service]);
      if (result.status === "ok") {
        return { status: "found", account: parseKeychainAccount(result.stdout) };
      }
      if (result.status === "notFound") return { status: "notFound" };
      return { status: "error" };
    },
  );

  const readMacosKeychainState = Effect.fnUntraced(function* (
    service: string,
    account: string | undefined,
  ): Effect.fn.Return<StoredJsonState> {
    const args = account
      ? ["find-generic-password", "-s", service, "-a", account, "-w"]
      : ["find-generic-password", "-s", service, "-w"];
    const result = yield* runSecurityCommand(args);
    if (result.status === "notFound") return { status: "missing" };
    if (result.status === "error") return { status: "unreadable" };
    const decoded = parsePlainJsonOrHexRecord(result.stdout);
    if (!decoded) return { status: "invalid" };
    return { status: "ok", bytes: decoded.bytes, parsed: decoded.parsed };
  });

  const readSourceMacosKeychainPayload = Effect.fnUntraced(function* (
    service: string,
    account: string | undefined,
  ) {
    const state = yield* readMacosKeychainState(service, account);
    if (state.status !== "ok") return null;
    return hasValidClaudeOauth(state.parsed) ? { bytes: state.bytes, parsed: state.parsed } : null;
  });

  const resolveKeychainServicesForDir = Effect.fnUntraced(function* (
    configDir: string,
    isDefault: boolean,
  ) {
    if (isDefault) return [DEFAULT_KEYCHAIN_SERVICE] as const;
    const primary = yield* claudeKeychainServiceForDir(configDir);
    const real = yield* safeRealPath(configDir);
    if (!real || real === configDir) return [primary] as const;
    const canonical = yield* claudeKeychainServiceForDir(real);
    return canonical === primary ? ([primary] as const) : ([primary, canonical] as const);
  });

  const resolveClaudeInstances = Effect.fnUntraced(function* () {
    const [settings, liveInstances] = yield* Effect.all([
      serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
      registry.listInstances,
    ]);
    const liveById = new Map<ProviderInstanceId, ProviderInstance>(
      liveInstances.map((instance) => [instance.instanceId, instance] as const),
    );
    const result = new Map<ProviderInstanceId, ResolvedClaudeInstanceDescriptor>();

    for (const liveInstance of liveInstances) {
      if (liveInstance.driverKind !== CLAUDE_DRIVER || !liveInstance.claudeRuntime) continue;
      const runtime = liveInstance.claudeRuntime;
      result.set(liveInstance.instanceId, {
        instanceId: liveInstance.instanceId,
        effectiveDir: runtime.configDir,
        canonicalDir: runtime.canonicalConfigDir,
        isDefault: runtime.isDefaultHome,
        accountConfigPath: runtime.accountConfigPath,
        canonicalAccountConfigPath: runtime.canonicalAccountConfigPath,
        keychainService: runtime.keychainService,
        bindingKey: liveInstance.auth?.credentialBinding?.key,
        liveInstance,
      });
    }

    if (settings) {
      const configMap = deriveProviderInstanceConfigMap(settings);
      for (const [rawId, entry] of Object.entries(configMap)) {
        if (entry.driver !== CLAUDE_DRIVER) continue;
        const instanceId = ProviderInstanceId.make(rawId);
        if (result.has(instanceId)) continue;
        const decoded = decodeClaudeSettings(entry.config ?? {});
        if (Option.isNone(decoded)) continue;
        const instanceEnvironment = yield* mergeProviderInstanceEnvironment(entry.environment, {});
        const layout = yield* resolveManagedClaudeHomeLayout(
          serverConfig.stateDir,
          instanceId,
          decoded.value,
          { instanceEnvironment, hostEnvironment },
        ).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        );
        const effectiveDir = layout.effectiveHomePath ?? layout.sharedHomePath;
        const isDefault =
          layout.mode === "direct" &&
          layout.effectiveHomePath === undefined &&
          effectiveDir === defaultClaudeDir;
        const accountConfigPath = isDefault
          ? defaultAccountConfigPath
          : path.join(effectiveDir, ".claude.json");
        const [canonicalDir, canonicalAccountConfigPath] = yield* Effect.all([
          resolveCanonicalPath(fileSystem, path, effectiveDir),
          resolveCanonicalPath(fileSystem, path, accountConfigPath),
        ]);
        const keychainService =
          hostPlatform !== "darwin"
            ? undefined
            : isDefault
              ? DEFAULT_KEYCHAIN_SERVICE
              : yield* claudeKeychainServiceForDir(effectiveDir);
        const liveInstance = liveById.get(instanceId);
        result.set(instanceId, {
          instanceId,
          effectiveDir,
          canonicalDir,
          isDefault,
          accountConfigPath,
          canonicalAccountConfigPath,
          keychainService,
          bindingKey: liveInstance?.auth?.credentialBinding?.key,
          liveInstance,
        });
      }
    }

    return Array.from(result.values());
  });

  const collectCandidates = Effect.fn("ClaudeCredentialService.collectCandidates")(function* (
    input: ClaudeScanCredentialsInput,
    instances: ReadonlyArray<ResolvedClaudeInstanceDescriptor>,
  ) {
    const byPath = new Map<string, CandidateDirectory>();
    const addCandidate = (candidate: CandidateDirectory) => {
      const normalized = path.resolve(candidate.configDir);
      const existing = byPath.get(normalized);
      if (!existing || sourcePriority(candidate.source) < sourcePriority(existing.source)) {
        byPath.set(normalized, { ...candidate, configDir: normalized });
      }
    };

    if (yield* isDirectory(defaultClaudeDir)) {
      addCandidate({
        configDir: defaultClaudeDir,
        source: "default",
        label: "Default (~/.claude)",
        isDefault: true,
      });
    } else if (
      yield* fileSystem.exists(defaultAccountConfigPath).pipe(Effect.orElseSucceed(() => false))
    ) {
      addCandidate({
        configDir: defaultClaudeDir,
        source: "default",
        label: "Default (~/.claude)",
        isDefault: true,
      });
    }

    const hostEnvConfigDir = hostEnvironment.CLAUDE_CONFIG_DIR?.trim();
    if (hostEnvConfigDir) {
      const resolvedEnvDir = path.resolve(hostEnvConfigDir);
      if (resolvedEnvDir !== defaultClaudeDir && (yield* isDirectory(resolvedEnvDir))) {
        addCandidate({
          configDir: resolvedEnvDir,
          source: "custom",
          label: path.basename(resolvedEnvDir) || resolvedEnvDir,
          isDefault: false,
        });
      }
    }

    const orcaProfilesRoot =
      hostPlatform === "darwin"
        ? path.join(homeDirectory, "Library", "Application Support", "orca", "claude-profiles")
        : hostPlatform === "win32"
          ? path.join(
              hostEnvironment.APPDATA?.trim() || path.join(homeDirectory, "AppData", "Roaming"),
              "orca",
              "claude-profiles",
            )
          : path.join(
              hostEnvironment.XDG_CONFIG_HOME?.trim() || path.join(homeDirectory, ".config"),
              "orca",
              "claude-profiles",
            );

    const orcaEntries = yield* fileSystem
      .readDirectory(orcaProfilesRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of orcaEntries) {
      const profileHome = path.join(orcaProfilesRoot, entry, "home");
      if (yield* isDirectory(profileHome)) {
        addCandidate({
          configDir: profileHome,
          source: "orca",
          label: `Orca (${entry.slice(0, 8)})`,
          isDefault: false,
        });
      }
    }

    const t3ClaudeRoot = path.join(serverConfig.stateDir, "providers", "claude");
    const t3ShadowEntries = yield* fileSystem
      .readDirectory(t3ClaudeRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of t3ShadowEntries) {
      const shadowDir = path.join(t3ClaudeRoot, entry, "shadow");
      if (yield* isDirectory(shadowDir)) {
        addCandidate({
          configDir: shadowDir,
          source: "t3Shadow",
          label: `T3 shadow (${entry})`,
          isDefault: false,
        });
      }
    }

    const homeEntries = yield* fileSystem
      .readDirectory(homeDirectory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of homeEntries) {
      if (!entry.startsWith(".claude-") && !entry.startsWith(".claude_")) continue;
      if (entry.startsWith(".claude.json")) continue;
      const candidate = path.join(homeDirectory, entry);
      if (!(yield* isDirectory(candidate))) continue;
      if (entry === ".claude-profiles" || entry === ".claude-t3") {
        const nested = yield* fileSystem
          .readDirectory(candidate)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        for (const sub of nested) {
          const nestedDir = path.join(candidate, sub);
          if (yield* isDirectory(nestedDir)) {
            addCandidate({
              configDir: nestedDir,
              source: "custom",
              label: sub,
              isDefault: false,
            });
          }
        }
        continue;
      }
      addCandidate({
        configDir: candidate,
        source: "custom",
        label: entry,
        isDefault: false,
      });
    }

    const ccsInstancesDir = path.join(homeDirectory, ".ccs", "instances");
    const ccsEntries = yield* fileSystem
      .readDirectory(ccsInstancesDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of ccsEntries) {
      const candidate = path.join(ccsInstancesDir, entry);
      if (yield* isDirectory(candidate)) {
        addCandidate({
          configDir: candidate,
          source: "custom",
          label: `CCS (${entry})`,
          isDefault: false,
        });
      }
    }

    const xdgClaudeDir = path.join(
      hostEnvironment.XDG_CONFIG_HOME?.trim() || path.join(homeDirectory, ".config"),
      "claude",
    );
    if (yield* isDirectory(xdgClaudeDir)) {
      addCandidate({
        configDir: xdgClaudeDir,
        source: "custom",
        label: ".config/claude",
        isDefault: false,
      });
    }

    for (const instance of instances) {
      if (yield* isDirectory(instance.effectiveDir)) {
        addCandidate({
          configDir: instance.effectiveDir,
          source: instance.isDefault ? "default" : "custom",
          label: instance.isDefault
            ? "Default (~/.claude)"
            : path.basename(instance.effectiveDir) || instance.effectiveDir,
          isDefault: instance.isDefault,
        });
      }
    }

    if (input.extraConfigDir) {
      const expanded = path.resolve(expandHomePath(input.extraConfigDir, homeDirectory));
      if (yield* isDirectory(expanded)) {
        addCandidate({
          configDir: expanded,
          source: "custom",
          label: path.basename(expanded) || expanded,
          isDefault: expanded === defaultClaudeDir,
        });
      }
    }

    return Array.from(byPath.values());
  });

  const scanCredentials = Effect.fn("ClaudeCredentialService.scanCredentials")(function* (
    input: ClaudeScanCredentialsInput,
  ) {
    if (!managedPolicy.providers.isDriverAllowed(CLAUDE_DRIVER)) {
      return yield* new ProviderSetupError({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        operation: "scan",
        detail: "Claude is disabled by your organization's policy.",
      });
    }

    const instances = yield* resolveClaudeInstances();
    const candidates = yield* collectCandidates(input, instances);
    const defaultProjectsReal = yield* safeRealPath(path.join(defaultClaudeDir, "projects"));

    const accounts: Array<ClaudeScannedAccount> = [];
    for (const candidate of candidates) {
      const accountConfigPath = candidate.isDefault
        ? defaultAccountConfigPath
        : path.join(candidate.configDir, ".claude.json");
      const meta = yield* readAccountMetadata(accountConfigPath);

      let hasCredential = (yield* readSourceCredentialsFilePayload(candidate.configDir)) !== null;
      if (!hasCredential && hostPlatform === "darwin") {
        const services = yield* resolveKeychainServicesForDir(
          candidate.configDir,
          candidate.isDefault,
        );
        for (const service of services) {
          const entry = yield* lookupMacosKeychainEntry(service);
          if (entry.status === "found") {
            hasCredential = true;
            break;
          }
        }
      }

      if (!hasCredential && meta.email === null) continue;

      const candidateProjectsReal = yield* safeRealPath(path.join(candidate.configDir, "projects"));
      const sharesDefaultProjects =
        defaultProjectsReal !== undefined &&
        candidateProjectsReal !== undefined &&
        defaultProjectsReal === candidateProjectsReal;

      const candidateCanonicalDir = yield* resolveCanonicalPath(
        fileSystem,
        path,
        candidate.configDir,
      );
      const candidateCanonicalAccountConfig = yield* resolveCanonicalPath(
        fileSystem,
        path,
        accountConfigPath,
      );
      const matchedInstanceIds = instances
        .filter(
          (instance) =>
            instance.canonicalAccountConfigPath === candidateCanonicalAccountConfig &&
            instance.canonicalDir === candidateCanonicalDir,
        )
        .map((instance) => instance.instanceId);

      accounts.push({
        configDir: candidate.configDir,
        source: candidate.source,
        label: candidate.label,
        email: meta.email,
        displayName: meta.displayName,
        orgId: meta.orgId,
        orgName: meta.orgName,
        planTier: meta.planTier,
        sharesDefaultProjects,
        hasCredential,
        matchedInstanceIds,
      });
    }

    accounts.sort((left, right) => {
      const priorityDiff = sourcePriority(left.source) - sourcePriority(right.source);
      if (priorityDiff !== 0) return priorityDiff;
      const emailDiff = (left.email ?? "").localeCompare(right.email ?? "");
      if (emailDiff !== 0) return emailDiff;
      return left.configDir.localeCompare(right.configDir);
    });

    return { accounts } satisfies ClaudeScanCredentialsResult;
  });

  const adoptCredential = Effect.fn("ClaudeCredentialService.adoptCredential")(function* (
    input: ClaudeAdoptCredentialInput,
  ) {
    const targetInstanceId = input.targetInstanceId;
    const failAdopt = (detail: string, cause?: unknown) =>
      new ProviderSetupError({
        instanceId: targetInstanceId,
        operation: "import",
        detail,
        ...(cause === undefined ? {} : { cause }),
      });

    if (!managedPolicy.providers.isDriverAllowed(CLAUDE_DRIVER)) {
      return yield* failAdopt("Claude is disabled by your organization's policy.");
    }

    const [settings, liveInstance, allInstances] = yield* Effect.all([
      serverSettings.getSettings.pipe(
        Effect.mapError((cause) => failAdopt("Could not read server settings.", cause)),
      ),
      registry.getInstance(targetInstanceId),
      resolveClaudeInstances(),
    ]);

    const targetConfigEntry = deriveProviderInstanceConfigMap(settings)[targetInstanceId];
    if (!targetConfigEntry || targetConfigEntry.driver !== CLAUDE_DRIVER) {
      return yield* failAdopt("The target provider instance is not a Claude instance.");
    }
    if (!liveInstance) {
      return yield* failAdopt("This Claude instance is no longer available.");
    }

    let targetRuntime: NonNullable<ProviderInstance["claudeRuntime"]>;
    if (liveInstance.claudeRuntime) {
      targetRuntime = liveInstance.claudeRuntime;
    } else {
      const decodedTarget = decodeClaudeSettings(targetConfigEntry.config ?? {});
      if (Option.isNone(decodedTarget)) {
        return yield* failAdopt("The target Claude configuration is invalid.");
      }
      const instanceEnvironment = yield* mergeProviderInstanceEnvironment(
        targetConfigEntry.environment,
        {},
      );
      const layout = yield* resolveManagedClaudeHomeLayout(
        serverConfig.stateDir,
        targetInstanceId,
        decodedTarget.value,
        { instanceEnvironment, hostEnvironment },
      ).pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      );
      const mergedTargetEnv = { ...hostEnvironment, ...instanceEnvironment };
      const targetSettingsEnv = yield* readClaudeSettingsEnv(
        { homePath: layout.effectiveHomePath ?? "" },
        undefined,
        mergedTargetEnv,
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        Effect.provideService(HostProcess.Platform, hostPlatform),
      );
      const configDir = layout.effectiveHomePath ?? layout.sharedHomePath;
      const isDefaultHome =
        layout.mode === "direct" &&
        layout.effectiveHomePath === undefined &&
        configDir === defaultClaudeDir;
      const accountConfigPath = isDefaultHome
        ? defaultAccountConfigPath
        : path.join(configDir, ".claude.json");
      const [canonicalConfigDir, canonicalAccountConfigPath] = yield* Effect.all([
        resolveCanonicalPath(fileSystem, path, configDir),
        resolveCanonicalPath(fileSystem, path, accountConfigPath),
      ]);
      const keychainService =
        hostPlatform !== "darwin"
          ? undefined
          : isDefaultHome
            ? DEFAULT_KEYCHAIN_SERVICE
            : yield* claudeKeychainServiceForDir(configDir);
      targetRuntime = {
        layout,
        configDir,
        canonicalConfigDir,
        isDefaultHome,
        accountConfigPath,
        canonicalAccountConfigPath,
        keychainService,
        usesExternalApiAuth: hasExternalClaudeApiAuth({
          ...mergedTargetEnv,
          ...targetSettingsEnv,
        }),
        prepareHome:
          layout.mode === "authOverlay"
            ? materializeClaudeShadowHome(layout, {
                seedAccountConfigFrom:
                  layout.sharedHomePath === defaultClaudeDir
                    ? defaultAccountConfigPath
                    : path.join(layout.sharedHomePath, ".claude.json"),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.mapError((cause) => failAdopt(cause.message, cause)),
              )
            : fileSystem
                .makeDirectory(configDir, { recursive: true })
                .pipe(
                  Effect.mapError((cause) =>
                    failAdopt("Could not create the Claude folder.", cause),
                  ),
                ),
      };
    }

    if (targetRuntime.usesExternalApiAuth) {
      return yield* failAdopt(
        "Remove custom API endpoint or API key overrides on this instance before adopting an Anthropic login.",
      );
    }

    const targetEffectiveDir = targetRuntime.configDir;
    const targetCanonicalDir = targetRuntime.canonicalConfigDir;
    const targetAccountConfigPath = targetRuntime.accountConfigPath;
    const targetCanonicalAccountConfigPath = targetRuntime.canonicalAccountConfigPath;
    const targetService =
      targetRuntime.keychainService ??
      (targetRuntime.isDefaultHome
        ? DEFAULT_KEYCHAIN_SERVICE
        : yield* claudeKeychainServiceForDir(targetEffectiveDir));
    const targetBindingKey = liveInstance.auth?.credentialBinding?.key;

    const targetFilePrecheck = yield* readTargetCredentialsFileState(targetEffectiveDir);
    const targetUsesFileStore = hostPlatform !== "darwin" || targetFilePrecheck.status === "ok";
    const affectedInstances = allInstances.filter(
      (instance) =>
        instance.instanceId === targetInstanceId ||
        (targetBindingKey !== undefined && instance.bindingKey === targetBindingKey) ||
        (targetUsesFileStore && instance.canonicalDir === targetCanonicalDir) ||
        instance.canonicalAccountConfigPath === targetCanonicalAccountConfigPath ||
        (hostPlatform === "darwin" &&
          instance.keychainService !== undefined &&
          instance.keychainService === targetService),
    );
    const affectedIds = new Set<ProviderInstanceId>([
      targetInstanceId,
      ...affectedInstances.map((instance) => instance.instanceId),
    ]);

    const lockedFields = managedPolicy.providers.lockedInstanceFields[CLAUDE_DRIVER] ?? [];
    if (
      lockedFields.includes("config.homePath") ||
      lockedFields.includes("config.shadowHomePath") ||
      lockedFields.includes("config.homeMode") ||
      Array.from(affectedIds).some((id) =>
        isManagedSettingPath(managedPolicy.summary, `providerInstances.${id}`),
      )
    ) {
      return yield* failAdopt(
        "Claude account configuration is locked by your organization's policy.",
      );
    }

    if (targetFilePrecheck.status === "invalid" || targetFilePrecheck.status === "unreadable") {
      return yield* failAdopt("Could not read the target Claude credentials file safely.");
    }

    const sourceConfigDir = path.resolve(expandHomePath(input.sourceConfigDir, homeDirectory));
    if (!(yield* isDirectory(sourceConfigDir))) {
      return yield* failAdopt("The selected Claude account directory does not exist.");
    }
    const sourceIsDefault = sourceConfigDir === defaultClaudeDir;
    const sourceAccountConfigPath = sourceIsDefault
      ? defaultAccountConfigPath
      : path.join(sourceConfigDir, ".claude.json");

    const [sourceCanonicalDir, sourceCanonicalAccountConfigPath] = yield* Effect.all([
      resolveCanonicalPath(fileSystem, path, sourceConfigDir),
      resolveCanonicalPath(fileSystem, path, sourceAccountConfigPath),
    ]);
    if (
      sourceConfigDir === targetEffectiveDir ||
      sourceCanonicalDir === targetCanonicalDir ||
      sourceCanonicalAccountConfigPath === targetCanonicalAccountConfigPath
    ) {
      return yield* failAdopt("This instance already uses the selected Claude account directory.");
    }

    // Read and validate source and target state before stopping active target sessions.
    let sourceCredPayload = yield* readSourceCredentialsFilePayload(sourceConfigDir);
    if (!sourceCredPayload && hostPlatform === "darwin") {
      const sourceServices = yield* resolveKeychainServicesForDir(sourceConfigDir, sourceIsDefault);
      const fallbackAcct = defaultKeychainAccount();
      for (const service of sourceServices) {
        const entry = yield* lookupMacosKeychainEntry(service);
        if (entry.status === "error") continue;
        const account = (entry.status === "found" ? entry.account : undefined) ?? fallbackAcct;
        sourceCredPayload = yield* readSourceMacosKeychainPayload(service, account);
        if (sourceCredPayload) break;
      }
    }
    if (!sourceCredPayload) {
      return yield* failAdopt(
        "Could not read a valid Claude OAuth credential from the selected directory.",
      );
    }

    const sourceAccountState = yield* readStoredJsonFile(sourceAccountConfigPath);
    if (sourceAccountState.status === "invalid" || sourceAccountState.status === "unreadable") {
      return yield* failAdopt("Could not read the selected Claude account metadata.");
    }
    const sourceAccountObj =
      sourceAccountState.status === "ok" ? sourceAccountState.parsed : undefined;

    const targetAccountPrecheck = yield* readStoredJsonFile(targetAccountConfigPath);
    if (
      targetAccountPrecheck.status === "invalid" ||
      targetAccountPrecheck.status === "unreadable"
    ) {
      return yield* failAdopt("Could not read the target .claude.json file safely.");
    }

    if (hostPlatform === "darwin") {
      const targetLookup = yield* lookupMacosKeychainEntry(targetService);
      if (targetLookup.status === "error") {
        return yield* failAdopt("Could not read the target Claude Keychain credentials safely.");
      }
      const targetAccount =
        (targetLookup.status === "found" ? targetLookup.account : undefined) ??
        defaultKeychainAccount();
      const targetKeychainPrecheck = yield* readMacosKeychainState(targetService, targetAccount);
      if (
        targetKeychainPrecheck.status === "invalid" ||
        targetKeychainPrecheck.status === "unreadable"
      ) {
        return yield* failAdopt("Could not read the target Claude Keychain credentials safely.");
      }
      const willWriteKeychain =
        targetKeychainPrecheck.status === "ok" || targetFilePrecheck.status === "missing";
      if (willWriteKeychain && !macosKeychainStore) {
        return yield* failAdopt("macOS Keychain access is unavailable on this host.");
      }
    }

    let backedUp = false;
    let verifiedEmail: string | null = null;

    const update = Effect.gen(function* () {
      const backupNonce = (yield* secureRandom
        .uuidV4()
        .pipe(
          Effect.mapError((cause) => failAdopt("Could not generate backup identifier.", cause)),
        )).slice(0, 8);
      const stamp = formatBackupStamp(yield* DateTime.now, backupNonce);

      if (targetRuntime.layout.mode === "authOverlay") {
        yield* targetRuntime.prepareHome;
      } else {
        yield* fileSystem
          .makeDirectory(targetEffectiveDir, { recursive: true })
          .pipe(
            Effect.mapError((cause) => failAdopt("Could not create the Claude folder.", cause)),
          );
      }

      const initialAccountState = yield* readStoredJsonFile(targetAccountConfigPath);
      if (initialAccountState.status === "invalid" || initialAccountState.status === "unreadable") {
        return yield* failAdopt("Could not read the target .claude.json file safely.");
      }

      const targetCredentialsPath = path.join(targetEffectiveDir, ".credentials.json");
      const initialFileState = yield* readTargetCredentialsFileState(targetEffectiveDir);
      if (initialFileState.status === "invalid" || initialFileState.status === "unreadable") {
        return yield* failAdopt("Could not read the target Claude credentials file safely.");
      }

      let targetAccount = defaultKeychainAccount();
      let initialKeychainState: StoredJsonState = { status: "missing" };
      if (hostPlatform === "darwin") {
        const targetLookup = yield* lookupMacosKeychainEntry(targetService);
        if (targetLookup.status === "error") {
          return yield* failAdopt("Could not read the target Claude Keychain credentials safely.");
        }
        targetAccount =
          (targetLookup.status === "found" ? targetLookup.account : undefined) ?? targetAccount;
        initialKeychainState = yield* readMacosKeychainState(targetService, targetAccount);
        if (
          initialKeychainState.status === "invalid" ||
          initialKeychainState.status === "unreadable"
        ) {
          return yield* failAdopt("Could not read the target Claude Keychain credentials safely.");
        }
      }

      const writeFileBackend = hostPlatform !== "darwin" || initialFileState.status === "ok";
      const writeKeychainBackend =
        hostPlatform === "darwin" &&
        (initialKeychainState.status === "ok" || initialFileState.status === "missing");

      if (writeKeychainBackend && !macosKeychainStore) {
        return yield* failAdopt("macOS Keychain access is unavailable on this host.");
      }

      const writeKeychainBytes = (
        service: string,
        account: string,
        bytes: Uint8Array,
        detail: string,
      ) =>
        macosKeychainStore!
          .writeGenericPassword({ service, account, bytes })
          .pipe(Effect.mapError((cause) => failAdopt(detail, cause)));

      // Back up all existing target artifacts before modifying anything.
      if (writeKeychainBackend && initialKeychainState.status === "ok") {
        const backupService = `${targetService}-t3-backup-${stamp}`;
        yield* writeKeychainBytes(
          backupService,
          targetAccount,
          initialKeychainState.bytes,
          "Could not back up the existing Claude Keychain credentials.",
        );
        const verifiedBackup = yield* readMacosKeychainState(backupService, targetAccount);
        if (verifiedBackup.status !== "ok") {
          return yield* failAdopt("Could not verify the Claude Keychain credential backup.");
        }
        backedUp = true;
      }

      if (writeFileBackend && initialFileState.status === "ok") {
        const backupCredPath = `${targetCredentialsPath}.t3-backup-${stamp}`;
        yield* writePrivateFileExclusive0600(
          fileSystem,
          backupCredPath,
          initialFileState.bytes,
        ).pipe(
          Effect.mapError((cause) =>
            failAdopt("Could not back up the existing Claude credentials file.", cause),
          ),
        );
        backedUp = true;
      }

      if (initialAccountState.status === "ok") {
        const backupAccountPath = `${targetAccountConfigPath}.t3-backup-${stamp}`;
        yield* writePrivateFileExclusive0600(
          fileSystem,
          backupAccountPath,
          initialAccountState.bytes,
        ).pipe(
          Effect.mapError((cause) =>
            failAdopt("Could not back up the existing .claude.json file.", cause),
          ),
        );
        backedUp = true;
      }

      let keychainCommitted = false;
      let fileCommitted = false;

      const rollbackCredentials = Effect.gen(function* () {
        if (keychainCommitted && macosKeychainStore) {
          if (initialKeychainState.status === "ok") {
            yield* macosKeychainStore
              .writeGenericPassword({
                service: targetService,
                account: targetAccount,
                bytes: initialKeychainState.bytes,
              })
              .pipe(Effect.ignore);
          } else {
            yield* macosKeychainStore
              .deleteGenericPassword({ service: targetService, account: targetAccount })
              .pipe(Effect.ignore);
          }
        }
        if (fileCommitted) {
          if (initialFileState.status === "ok") {
            yield* atomicWritePrivateFile0600(
              fileSystem,
              path,
              targetCredentialsPath,
              initialFileState.bytes,
            ).pipe(Effect.ignore);
          } else {
            yield* fileSystem.remove(targetCredentialsPath).pipe(Effect.ignore);
          }
        }
      });

      // Phase 1: commit credentials (Keychain and/or .credentials.json) and verify readback.
      if (writeKeychainBackend) {
        const mergedKeychain: Record<string, unknown> =
          initialKeychainState.status === "ok"
            ? {
                ...initialKeychainState.parsed,
                claudeAiOauth: sourceCredPayload.parsed.claudeAiOauth,
              }
            : { claudeAiOauth: sourceCredPayload.parsed.claudeAiOauth };
        yield* writeKeychainBytes(
          targetService,
          targetAccount,
          encodeCompactJsonBytes(mergedKeychain),
          "Could not update Claude Keychain credentials.",
        );
        keychainCommitted = true;
        const verifiedKeychain = yield* readMacosKeychainState(targetService, targetAccount);
        if (
          verifiedKeychain.status !== "ok" ||
          !sameJsonValue(
            verifiedKeychain.parsed.claudeAiOauth,
            sourceCredPayload.parsed.claudeAiOauth,
          )
        ) {
          yield* rollbackCredentials;
          return yield* failAdopt("Could not verify the updated Claude Keychain credentials.");
        }
      }

      if (writeFileBackend) {
        const mergedFile: Record<string, unknown> =
          initialFileState.status === "ok"
            ? {
                ...initialFileState.parsed,
                claudeAiOauth: sourceCredPayload.parsed.claudeAiOauth,
              }
            : { claudeAiOauth: sourceCredPayload.parsed.claudeAiOauth };
        yield* atomicWritePrivateFile0600(
          fileSystem,
          path,
          targetCredentialsPath,
          encodePrettyJson(mergedFile),
        ).pipe(
          Effect.mapError((cause) => failAdopt("Could not write Claude credentials file.", cause)),
          Effect.onError(() => rollbackCredentials),
        );
        fileCommitted = true;
        const verifiedFile = yield* readTargetCredentialsFileState(targetEffectiveDir);
        if (
          verifiedFile.status !== "ok" ||
          !sameJsonValue(verifiedFile.parsed.claudeAiOauth, sourceCredPayload.parsed.claudeAiOauth)
        ) {
          yield* rollbackCredentials;
          return yield* failAdopt("Could not verify the updated Claude credentials file.");
        }
      }

      // Phase 2: commit .claude.json account metadata; roll back Phase 1 if this fails.
      const nextTargetAccount: Record<string, unknown> =
        initialAccountState.status === "ok" ? { ...initialAccountState.parsed } : {};
      if (sourceAccountObj && sourceAccountObj.oauthAccount !== undefined) {
        nextTargetAccount.oauthAccount = sourceAccountObj.oauthAccount;
      } else {
        delete nextTargetAccount.oauthAccount;
      }
      for (const key of ACCOUNT_SCOPED_CLAUDE_JSON_KEYS) {
        if (sourceAccountObj && sourceAccountObj[key] !== undefined) {
          nextTargetAccount[key] = sourceAccountObj[key];
        } else {
          delete nextTargetAccount[key];
        }
      }
      for (const key of STALE_ACCOUNT_CLAUDE_JSON_KEYS) {
        delete nextTargetAccount[key];
      }

      yield* atomicWritePrivateFile0600(
        fileSystem,
        path,
        targetAccountConfigPath,
        encodePrettyJson(nextTargetAccount),
      ).pipe(
        Effect.mapError((cause) =>
          failAdopt("Could not write Claude account configuration.", cause),
        ),
        Effect.onError(() => rollbackCredentials),
      );

      const verifiedAccountState = yield* readStoredJsonFile(targetAccountConfigPath);
      if (
        verifiedAccountState.status !== "ok" ||
        !sameJsonValue(verifiedAccountState.parsed.oauthAccount, nextTargetAccount.oauthAccount)
      ) {
        yield* rollbackCredentials;
        return yield* failAdopt("Could not verify the updated Claude account configuration.");
      }

      // Clear per-account remote organization policy cache so the new account fetches its own.
      const remoteSettingsPath = path.join(targetEffectiveDir, "remote-settings.json");
      const remoteSettingsIsSymlink = yield* fileSystem.readLink(remoteSettingsPath).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!remoteSettingsIsSymlink) {
        yield* fileSystem.remove(remoteSettingsPath).pipe(Effect.ignore);
      }

      const verifiedMeta = yield* readAccountMetadata(targetAccountConfigPath);
      verifiedEmail = verifiedMeta.email;

      yield* Effect.forEach(
        affectedInstances,
        (affected) =>
          affected.liveInstance
            ? (affected.liveInstance.auth?.invalidate ??
              affected.liveInstance.invalidateCaches ??
              Effect.void)
            : Effect.void,
        { discard: true },
      );

      yield* liveInstance.snapshot.refresh.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to refresh Claude snapshot after credential adoption.", {
            instanceId: targetInstanceId,
            cause,
          }),
        ),
      );
    });

    yield* providerAuth.adoptCredentials({
      instanceId: targetInstanceId,
      update: update.pipe(
        Effect.asVoid,
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    });

    return {
      instanceId: targetInstanceId,
      email: verifiedEmail,
      backedUp,
    } satisfies ClaudeAdoptCredentialResult;
  });

  return ClaudeCredentialService.of({
    scanCredentials,
    adoptCredential,
  });
});

export const layer = Layer.effect(ClaudeCredentialService, make);
