import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  requireSettingsSecretLiteral,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts/settingsSecretValue";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isExecutableOnPath } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as CnbClient from "../shared/definition.ts";
import * as Hosts from "./cnbHosts.ts";

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);
const REFRESH_MARGIN_SECONDS = 60;

export const CnbCredentialSource = Schema.Literals(["settings", "env", "cnb"]);
export type CnbCredentialSource = typeof CnbCredentialSource.Type;

export interface CnbCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: CnbCredentialSource;
  readonly apiOrigin: string;
}

export class CnbCliMissingError extends Schema.TaggedError<CnbCliMissingError>()(
  "CnbCliMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return `No CNB credential for ${this.host}: save a token in Settings, set CNB_TOKEN, or install the CNB CLI and run \`cnb login\`.`;
  }
}

export class CnbNotSignedInError extends Schema.TaggedError<CnbNotSignedInError>()(
  "CnbNotSignedInError",
  { host: Schema.String },
) {
  override get message(): string {
    const login =
      this.host === CnbClient.CNB_PUBLIC_HOST ? "cnb login" : `cnb login --host ${this.host}`;
    return `No CNB credential for ${this.host}: run \`${login}\`, save a token in Settings, or set CNB_TOKEN.`;
  }
}

export class CnbHostDisabledError extends Schema.TaggedError<CnbHostDisabledError>()(
  "CnbHostDisabledError",
  { host: Schema.String },
) {
  override get message(): string {
    return `CNB host ${this.host} is turned off in Settings.`;
  }
}

export class CnbCliFailedError extends Schema.TaggedError<CnbCliFailedError>()(
  "CnbCliFailedError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The CNB CLI could not refresh a credential for ${this.host}. Check \`cnb status\` on the server.`;
  }
}

export class CnbCliTimeoutError extends Schema.TaggedError<CnbCliTimeoutError>()(
  "CnbCliTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The CNB CLI did not respond for ${this.host} within ${this.timeoutMs / 1000} seconds. Try again.`;
  }
}

export type CnbCredentialUnavailableError =
  | CnbCliMissingError
  | CnbNotSignedInError
  | CnbHostDisabledError
  | CnbCliFailedError
  | CnbCliTimeoutError
  | SettingsSecretUnresolvedError;

export class CnbCredentials extends Context.Service<
  CnbCredentials,
  {
    readonly get: (host: string) => Effect.Effect<CnbCredential, CnbCredentialUnavailableError>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
    readonly configuredHosts: () => Effect.Effect<ReadonlyArray<string>>;
  }
>()("@t3tools/source-control-cnb/server/CnbCredentials") {}

const CliTokenFile = Schema.Struct({
  access_token: Schema.optional(Schema.String),
  expires_at: Schema.optional(Schema.Finite),
  platform_url: Schema.optional(Schema.String),
  login_host: Schema.optional(Schema.String),
});
const decodeCliTokenFile = Schema.decodeUnknownOption(Schema.fromJsonString(CliTokenFile));

export function hostEnvVarName(host: string): string {
  return `CNB_TOKEN_${host.replace(/[^a-zA-Z0-9]/gu, "")}`;
}

export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const normalized = Hosts.normalizeCnbHost(host);
  if (normalized.length === 0) return null;
  const hostSpecific = env[hostEnvVarName(normalized)]?.trim();
  if (hostSpecific) return hostSpecific;
  if (
    normalized === CnbClient.CNB_PUBLIC_HOST ||
    Hosts.isApiEndpointForHost(normalized, env.CNB_API_ENDPOINT)
  ) {
    return env.CNB_TOKEN?.trim() || null;
  }
  return null;
}

const isNotFoundSpawnError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "VcsProcessSpawnError" &&
  "cause" in error &&
  error.cause instanceof PlatformError.PlatformError &&
  error.cause.reason._tag === "NotFound";

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  const tokenFilePath = `${homeDirectory.replace(/[/\\]+$/u, "")}/.cnb/token`;

  const readCliTokenFile = () =>
    fileSystem.readFileString(tokenFilePath).pipe(
      Effect.map((raw) => Option.getOrNull(decodeCliTokenFile(raw))),
      Effect.orElseSucceed(() => null),
    );

  const cliTokenHost = (entry: typeof CliTokenFile.Type) =>
    Hosts.normalizeCnbHost(entry.platform_url?.trim() || CnbClient.CNB_PUBLIC_HOST);

  const refreshCliToken = (host: string) =>
    sourceControlHost.process
      .run({
        operation: "CnbCredentials.refreshCliToken",
        command: "cnb",
        args: ["status"],
        cwd: workingDirectory,
        env: { CNB_TOKEN: "" },
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 8_000,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.mapError((error) =>
          isNotFoundSpawnError(error)
            ? new CnbCliMissingError({ host })
            : error._tag === "VcsProcessTimeoutError"
              ? new CnbCliTimeoutError({
                  host,
                  timeoutMs: error.timeoutMs,
                  cause: error,
                })
              : new CnbCliFailedError({ host, cause: error }),
        ),
        Effect.asVoid,
      );

  const fromCliTokenFile = Effect.fn("CnbCredentials.fromCliTokenFile")(function* (host: string) {
    let entry = yield* readCliTokenFile();
    if (entry === null || cliTokenHost(entry) !== host) return null;
    const nowSeconds = (yield* Clock.currentTimeMillis) / 1_000;
    const token = entry.access_token?.trim() ?? "";
    const needsRefresh =
      token.length === 0 ||
      (entry.expires_at !== undefined && entry.expires_at - REFRESH_MARGIN_SECONDS <= nowSeconds);
    if (needsRefresh) {
      yield* refreshCliToken(host);
      entry = yield* readCliTokenFile();
      if (entry === null || cliTokenHost(entry) !== host) return null;
    }
    const refreshedToken = entry.access_token?.trim() ?? "";
    const refreshedNow = (yield* Clock.currentTimeMillis) / 1_000;
    if (
      refreshedToken.length === 0 ||
      (entry.expires_at !== undefined && entry.expires_at <= refreshedNow)
    ) {
      return null;
    }
    return {
      host,
      token: Redacted.make(refreshedToken),
      source: "cnb" as const,
      apiOrigin: Hosts.apiOriginForHost(host, environment, entry.login_host),
    } satisfies CnbCredential;
  });

  const readSettings = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      CnbClient.settings,
      settings.sourceControlHosts[CnbClient.definition.kind],
    );

  const hostChoice = (host: string) =>
    sourceControlHost.settings.get.pipe(
      Effect.map((settings) => readSettings(settings).hosts[host]),
      Effect.orElseSucceed(() => undefined),
    );

  const savedToken = (host: string) =>
    sourceControlHost.settings.getWithSecrets(CnbClient.definition.kind).pipe(
      Effect.map((settings) => ({
        token: readSettings(settings).tokens[host],
        secretProviders: settings.secretProviders,
      })),
      Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
      Effect.flatMap(({ token, secretProviders }) =>
        requireSettingsSecretLiteral(token, secretProviders),
      ),
      Effect.map((token) => token.trim() || null),
    );

  const lookup = Effect.fn("CnbCredentials.lookup")(function* (host: string) {
    const fromEnv = environmentToken(host, environment);
    if (fromEnv !== null) {
      return {
        host,
        token: Redacted.make(fromEnv),
        source: "env" as const,
        apiOrigin: Hosts.apiOriginForHost(host, environment),
      } satisfies CnbCredential;
    }
    const fromFile = yield* fromCliTokenFile(host);
    if (fromFile !== null) return fromFile;
    const hasCli = yield* isExecutableOnPath("cnb");
    return yield* hasCli ? new CnbNotSignedInError({ host }) : new CnbCliMissingError({ host });
  });

  const cache = yield* Cache.makeWith(lookup, {
    capacity: 8,
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? TOKEN_TTL
        : Exit.findErrorOption(exit).pipe(
              Option.exists(
                (error) =>
                  error._tag === "CnbCliFailedError" || error._tag === "CnbCliTimeoutError",
              ),
            )
          ? Duration.zero
          : MISSING_TTL,
  });

  return CnbCredentials.of({
    get: Effect.fn("CnbCredentials.get")(function* (rawHost) {
      const host = Hosts.normalizeCnbHost(rawHost);
      const choice = yield* hostChoice(host);
      if (choice?.enabled === false) return yield* new CnbHostDisabledError({ host });
      const saved = yield* savedToken(host);
      if (saved !== null) {
        return {
          host,
          token: Redacted.make(saved),
          source: "settings" as const,
          apiOrigin: Hosts.apiOriginForHost(host, environment),
        };
      }
      return yield* Cache.get(cache, host);
    }),
    invalidate: Effect.fn("CnbCredentials.invalidate")(function (rawHost) {
      return Cache.invalidate(cache, Hosts.normalizeCnbHost(rawHost));
    }),
    configuredHosts: Effect.fn("CnbCredentials.configuredHosts")(function* () {
      const settings = yield* sourceControlHost.settings.get.pipe(
        Effect.map(readSettings),
        Effect.orElseSucceed(() => readSettings({ sourceControlHosts: {} } as ServerSettings)),
      );
      const hosts = new Set<string>();
      for (const [host, token] of Object.entries(settings.tokens)) {
        const hasValue =
          isSecretReference(token) || (typeof token === "string" && token.trim() !== "");
        if (hasValue && settings.hosts[host]?.enabled !== false) {
          hosts.add(Hosts.normalizeCnbHost(host));
        }
      }
      const entry = yield* readCliTokenFile();
      if (entry !== null && (entry.access_token?.trim() ?? "") !== "") {
        const cliHost = cliTokenHost(entry);
        if (cliHost && settings.hosts[cliHost]?.enabled !== false) {
          hosts.add(cliHost);
        }
      }
      return [...hosts];
    }),
  });
});

export const layer = Layer.effect(CnbCredentials, make);
