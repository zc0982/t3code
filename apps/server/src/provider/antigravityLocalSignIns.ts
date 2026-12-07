// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite reads the VS Code IDE state database read-only, and node:module loads ffi-rs in single-executable builds.
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";

import type { AntigravityAccount, AntigravityLocalAccountSource } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { protoFields } from "./acp/AntigravityChildWork.ts";
import { decodeAntigravityStoredSignIn } from "./antigravityAccountFile.ts";
import { ANTIGRAVITY_TOKEN_FILE } from "./antigravityAuthSupport.ts";

// agy keeps each sign-in in the OS keyring (go-keyring, service "gemini"), or in a file under
// ~/.gemini when file token storage is forced or no keyring is available. The Antigravity app
// shares the CLI's entry.
const KEYRING_SERVICE = "gemini";
const MAX_VALUE_BYTES = 64 * 1024;
const MAX_LEGACY_IDE_STATE_BYTES = 4 * 1024 * 1024;
const ADVAPI32_LIBRARY = "t3-antigravity-advapi32";
const NTDLL_LIBRARY = "t3-antigravity-ntdll";
const CRED_TYPE_GENERIC = 1;
const CREDENTIALW_HEADER_BYTES = 48;
const CREDENTIAL_BLOB_SIZE_OFFSET = 32;
const CREDENTIAL_BLOB_PTR_OFFSET = 40;
const IDE_FOLDER_NAMES = [
  "Antigravity IDE",
  "antigravity-ide",
  "antigravity_ide",
  "Antigravity",
] as const;
const IDE_SMALL_STATE_KEYS = [
  "antigravityUnifiedStateSync.oauthToken",
  "antigravityUnifiedStateSync.userStatus",
  "cloudcode.userState",
] as const;
const IDE_LEGACY_STATE_KEY = "jetskiStateSync.agentManagerInitState";

const requireForFfi = NodeModule.createRequire(import.meta.url);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface AntigravityLocalSignIn {
  readonly id: string;
  readonly source: AntigravityLocalAccountSource;
  readonly account: AntigravityAccount;
}

export type WindowsCredentialFfi = Pick<typeof import("ffi-rs"), "DataType" | "load" | "open">;

// The ACP store holds Google's authorized-user credential, which does not name the account.
const AuthorizedUser = Schema.Struct({
  refresh_token: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
});
const decodeAuthorizedUser = Schema.decodeUnknownOption(Schema.fromJsonString(AuthorizedUser));

const AuthStateWithContext = Schema.Struct({
  state: Schema.optional(Schema.String),
  token: Schema.optional(Schema.Struct({ refreshToken: Schema.optional(Schema.String) })),
});
const decodeAuthStateWithContext = Schema.decodeUnknownOption(
  Schema.fromJsonString(AuthStateWithContext),
);

const CloudcodeUserState = Schema.Struct({
  state: Schema.optional(Schema.String),
  user: Schema.optional(Schema.Struct({ email: Schema.optional(Schema.String) })),
});
const decodeCloudcodeUserState = Schema.decodeUnknownOption(
  Schema.fromJsonString(CloudcodeUserState),
);

const JwtPayload = Schema.Struct({
  email: Schema.optional(Schema.String),
});
const decodeJwtPayload = Schema.decodeUnknownOption(Schema.fromJsonString(JwtPayload));

// go-keyring wraps values on macOS so `security` round-trips them.
function unwrapGoKeyringValue(value: string): string | undefined {
  if (value.startsWith("go-keyring-base64:")) {
    return Result.getOrUndefined(Base64.decodeString(value.slice("go-keyring-base64:".length)));
  }
  if (value.startsWith("go-keyring-encoded:")) {
    return Result.getOrUndefined(Hex.decodeString(value.slice("go-keyring-encoded:".length)));
  }
  return value;
}

export function decodeAntigravityLocalSignIn(value: string): AntigravityAccount | undefined {
  const text = unwrapGoKeyringValue(value.trim());
  if (text === undefined) return undefined;
  const stored =
    decodeAntigravityStoredSignIn(text) ??
    decodeAuthorizedUser(text).pipe(
      Option.map((user) => ({ email: "", refreshToken: user.refresh_token })),
      Option.getOrUndefined,
    );
  if (stored === undefined) return undefined;
  const refreshToken = validRefreshToken(stored.refreshToken);
  if (refreshToken === undefined) return undefined;
  return {
    email: sanitizeAntigravityAccountEmail(stored.email, refreshToken),
    refreshToken,
  };
}

/**
 * Reads a Windows Credential Manager `CRED_TYPE_GENERIC` entry via Win32 `CredReadW` / `CredFree`
 * and `ntdll.dll` `RtlMoveMemory` (available on both x64 and arm64).
 */
export function createWindowsCredentialReaderFromFfi(
  ffi: WindowsCredentialFfi,
): (target: string) => string | undefined {
  const { DataType, load, open } = ffi;
  let opened = false;
  return (target: string) => {
    if (!opened) {
      open({ library: ADVAPI32_LIBRARY, path: "advapi32.dll" });
      open({ library: NTDLL_LIBRARY, path: "ntdll.dll" });
      opened = true;
    }
    const credPtrOut = Buffer.alloc(8);
    const ok = load({
      library: ADVAPI32_LIBRARY,
      funcName: "CredReadW",
      retType: DataType.I32,
      paramsType: [DataType.WString, DataType.U32, DataType.U32, DataType.U8Array],
      paramsValue: [target, CRED_TYPE_GENERIC, 0, credPtrOut],
    });
    const credPtr = credPtrOut.readBigInt64LE(0);
    if (ok === 0 || credPtr === 0n) {
      return undefined;
    }
    try {
      const header = Buffer.alloc(CREDENTIALW_HEADER_BYTES);
      load({
        library: NTDLL_LIBRARY,
        funcName: "RtlMoveMemory",
        retType: DataType.Void,
        paramsType: [DataType.U8Array, DataType.BigInt, DataType.U64],
        paramsValue: [header, credPtr, CREDENTIALW_HEADER_BYTES],
      });
      const blobSize = header.readUInt32LE(CREDENTIAL_BLOB_SIZE_OFFSET);
      const blobPtr = header.readBigInt64LE(CREDENTIAL_BLOB_PTR_OFFSET);
      if (blobSize === 0 || blobSize > MAX_VALUE_BYTES || blobPtr === 0n) {
        return undefined;
      }
      const blob = Buffer.alloc(blobSize);
      load({
        library: NTDLL_LIBRARY,
        funcName: "RtlMoveMemory",
        retType: DataType.Void,
        paramsType: [DataType.U8Array, DataType.BigInt, DataType.U64],
        paramsValue: [blob, blobPtr, blobSize],
      });
      try {
        return utf8Decoder.decode(blob);
      } catch {
        return undefined;
      }
    } finally {
      try {
        load({
          library: ADVAPI32_LIBRARY,
          funcName: "CredFree",
          retType: DataType.Void,
          paramsType: [DataType.BigInt],
          paramsValue: [credPtr],
        });
      } catch {}
    }
  };
}

export function openWindowsCredentialReader(): (target: string) => string | undefined {
  return createWindowsCredentialReaderFromFfi(requireForFfi("ffi-rs") as WindowsCredentialFfi);
}

let cachedWindowsCredentialReader: ((target: string) => string | undefined) | null | undefined;

function defaultWindowsCredentialReader(
  hostPlatform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): ((target: string) => string | undefined) | undefined {
  if (hostPlatform !== "win32" || (architecture !== "x64" && architecture !== "arm64")) {
    return undefined;
  }
  if (cachedWindowsCredentialReader === undefined) {
    try {
      cachedWindowsCredentialReader = openWindowsCredentialReader();
    } catch {
      cachedWindowsCredentialReader = null;
    }
  }
  return cachedWindowsCredentialReader ?? undefined;
}

function strictBase64Bytes(text: string): Uint8Array | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/u.test(trimmed)) {
    return undefined;
  }
  return Result.getOrUndefined(Base64.decode(trimmed));
}

function safeProtoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  try {
    return protoFields(bytes);
  } catch {
    return [];
  }
}

function protoBytes(bytes: Uint8Array, field: number): Uint8Array | undefined {
  for (const [number, value] of safeProtoFields(bytes)) {
    if (number === field) return value;
  }
  return undefined;
}

function protoString(bytes: Uint8Array | undefined, field: number): string | undefined {
  const value = bytes === undefined ? undefined : protoBytes(bytes, field);
  if (value === undefined) return undefined;
  try {
    return utf8Decoder.decode(value);
  } catch {
    return undefined;
  }
}

function decodeUnifiedTopicEntries(outerBase64: string): ReadonlyMap<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  const outer = strictBase64Bytes(outerBase64);
  if (outer === undefined) return entries;
  for (const [field, entryBytes] of safeProtoFields(outer)) {
    if (field !== 1) continue;
    const key = protoString(entryBytes, 1);
    const valueOrRow = protoBytes(entryBytes, 2);
    if (key === undefined || valueOrRow === undefined) continue;
    const rowFields = safeProtoFields(valueOrRow);
    // Require a single field-1 Row wrapper so a multi-field legacy OAuthTokenInfo is not unwrapped.
    const payload =
      rowFields.length === 1 && rowFields[0]?.[0] === 1 ? rowFields[0][1] : valueOrRow;
    let decoded: Uint8Array | undefined;
    try {
      decoded = strictBase64Bytes(utf8Decoder.decode(payload));
    } catch {
      decoded = undefined;
    }
    entries.set(key, decoded ?? payload);
  }
  return entries;
}

function decodeEmailFromJwt(idToken: string | undefined): string | undefined {
  if (idToken === undefined) return undefined;
  const parts = idToken.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  const payload = Result.getOrUndefined(Base64Url.decodeString(parts[1]));
  if (payload === undefined) return undefined;
  return decodeJwtPayload(payload).pipe(
    Option.map((decoded) => decoded.email),
    Option.getOrUndefined,
  );
}

function validRefreshToken(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384 || /\s/u.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validEmail(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const at = trimmed.indexOf("@");
  if (
    trimmed.length === 0 ||
    trimmed.length > 320 ||
    /\s/u.test(trimmed) ||
    hasControlCharacter(trimmed) ||
    at <= 0 ||
    at !== trimmed.lastIndexOf("@") ||
    at >= trimmed.length - 1
  ) {
    return undefined;
  }
  return trimmed;
}

export function sanitizeAntigravityAccountEmail(
  value: string | undefined,
  refreshToken: string,
): string {
  const email = validEmail(value);
  return email !== undefined && email !== refreshToken ? email : "";
}

function firstSanitizedEmail(
  candidates: ReadonlyArray<string | undefined>,
  refreshToken: string,
): string {
  for (const candidate of candidates) {
    const sanitized = sanitizeAntigravityAccountEmail(candidate, refreshToken);
    if (sanitized !== "") return sanitized;
  }
  return "";
}

/** Decodes VS Code-based Antigravity IDE `ItemTable` entries (unified >= 1.16.5 and legacy < 1.16.5). */
export function decodeAntigravityIdeState(
  items: ReadonlyMap<string, string>,
): AntigravityAccount | undefined {
  const rawCloudcode = items.get("cloudcode.userState");
  const cloudcode =
    rawCloudcode === undefined
      ? undefined
      : Option.getOrUndefined(decodeCloudcodeUserState(rawCloudcode));
  const cloudcodeSignedOut = cloudcode?.state !== undefined && cloudcode.state !== "signedIn";
  const cloudcodeEmail =
    cloudcode !== undefined && !cloudcodeSignedOut ? cloudcode.user?.email : undefined;

  const rawUnifiedOauth = items.get("antigravityUnifiedStateSync.oauthToken");
  const rawUserStatus = items.get("antigravityUnifiedStateSync.userStatus");
  if (rawUnifiedOauth !== undefined || rawUserStatus !== undefined) {
    if (rawUnifiedOauth === undefined) return undefined;
    const topicEntries = decodeUnifiedTopicEntries(rawUnifiedOauth);
    const authStateBytes = topicEntries.get("authStateWithContextSentinelKey");
    let authContext: typeof AuthStateWithContext.Type | undefined;
    if (authStateBytes !== undefined) {
      try {
        authContext = Option.getOrUndefined(
          decodeAuthStateWithContext(utf8Decoder.decode(authStateBytes)),
        );
      } catch {
        authContext = undefined;
      }
    }
    if (authContext?.state !== undefined && authContext.state !== "signedIn") {
      return undefined;
    }
    if (cloudcodeSignedOut && authContext?.state !== "signedIn") {
      return undefined;
    }

    const userStatusPayload =
      rawUserStatus === undefined
        ? undefined
        : decodeUnifiedTopicEntries(rawUserStatus).get("userStatusSentinelKey");
    const userStatusEmail = protoString(userStatusPayload, 7);

    const oauthInfo = topicEntries.get("oauthTokenInfoSentinelKey");
    const oauthRefresh = validRefreshToken(protoString(oauthInfo, 3));
    if (oauthRefresh !== undefined) {
      const idTokenEmail = decodeEmailFromJwt(protoString(oauthInfo, 5));
      return {
        email: firstSanitizedEmail([idTokenEmail, userStatusEmail, cloudcodeEmail], oauthRefresh),
        refreshToken: oauthRefresh,
      };
    }

    const contextRefresh = validRefreshToken(authContext?.token?.refreshToken);
    if (contextRefresh === undefined) return undefined;
    return {
      email: firstSanitizedEmail([userStatusEmail, cloudcodeEmail], contextRefresh),
      refreshToken: contextRefresh,
    };
  }

  if (cloudcodeSignedOut) return undefined;
  const legacyRaw = items.get(IDE_LEGACY_STATE_KEY);
  const legacyBytes = legacyRaw === undefined ? undefined : strictBase64Bytes(legacyRaw);
  if (legacyBytes === undefined) return undefined;
  const legacyOauth = protoBytes(legacyBytes, 6);
  const refreshToken = validRefreshToken(protoString(legacyOauth, 3));
  if (refreshToken === undefined) return undefined;
  const idTokenEmail = decodeEmailFromJwt(protoString(legacyOauth, 5));
  const legacyEmail = protoString(protoBytes(legacyBytes, 19), 7);
  return {
    email: firstSanitizedEmail([idTokenEmail, legacyEmail], refreshToken),
    refreshToken,
  };
}

function envValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const value =
    platform === "win32"
      ? Object.entries(environment).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1]
      : environment[name];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function antigravityIdeDatabasePaths(
  path: Path.Path,
  platform: NodeJS.Platform,
  userHome: string,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const candidates: Array<string> = [];
  if (platform === "darwin") {
    for (const folder of IDE_FOLDER_NAMES) {
      candidates.push(
        path.join(
          userHome,
          "Library",
          "Application Support",
          folder,
          "User",
          "globalStorage",
          "state.vscdb",
        ),
      );
    }
  } else if (platform === "win32") {
    const appData =
      envValue(environment, "APPDATA", "win32") ?? path.join(userHome, "AppData", "Roaming");
    const localAppData =
      envValue(environment, "LOCALAPPDATA", "win32") ?? path.join(userHome, "AppData", "Local");
    for (const folder of IDE_FOLDER_NAMES) {
      candidates.push(path.join(appData, folder, "User", "globalStorage", "state.vscdb"));
      candidates.push(
        path.join(
          localAppData,
          "Programs",
          folder,
          "data",
          "user-data",
          "User",
          "globalStorage",
          "state.vscdb",
        ),
      );
      candidates.push(
        path.join(
          localAppData,
          folder,
          "data",
          "user-data",
          "User",
          "globalStorage",
          "state.vscdb",
        ),
      );
    }
  } else if (platform === "linux") {
    const configHome =
      envValue(environment, "XDG_CONFIG_HOME", "linux") ?? path.join(userHome, ".config");
    for (const folder of IDE_FOLDER_NAMES) {
      candidates.push(path.join(configHome, folder, "User", "globalStorage", "state.vscdb"));
    }
  }
  return [...new Set(candidates)];
}

function keyringLookup(platform: NodeJS.Platform, account: string) {
  switch (platform) {
    case "darwin":
      return ChildProcess.make("security", [
        "find-generic-password",
        "-s",
        KEYRING_SERVICE,
        "-a",
        account,
        "-w",
      ]);
    case "linux":
      return ChildProcess.make("secret-tool", [
        "lookup",
        "service",
        KEYRING_SERVICE,
        "username",
        account,
      ]);
    default:
      return undefined;
  }
}

/** Never fails: a store that is missing, locked, or unreadable has no sign-in to offer. */
export const scanAntigravityLocalSignIns = Effect.fn("scanAntigravityLocalSignIns")(
  function* (input: {
    readonly platform: NodeJS.Platform;
    readonly userHome: string;
    readonly architecture?: NodeJS.Architecture;
    readonly environment?: NodeJS.ProcessEnv;
    readonly readKeyring?: (account: string) => Effect.Effect<string | undefined>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const digest = yield* Digest.Digest;
    const hostPlatform = yield* HostProcess.Platform;
    const hostArchitecture = yield* HostProcess.Architecture;

    // Errors are dropped, never logged: these reads carry credentials.
    const readKeyring =
      input.readKeyring ??
      ((account: string) => {
        if (input.platform === "win32") {
          const reader = defaultWindowsCredentialReader(
            hostPlatform,
            input.architecture ?? hostArchitecture,
          );
          return reader === undefined
            ? Effect.undefined
            : Effect.sync(() => {
                try {
                  return reader(`${KEYRING_SERVICE}:${account}`);
                } catch {
                  return undefined;
                }
              });
        }
        const command = keyringLookup(input.platform, account);
        if (command === undefined) return Effect.undefined;
        return Effect.gen(function* () {
          const child = yield* spawner.spawn(command);
          const [stdout, , exitCode] = yield* Effect.all(
            [
              collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_VALUE_BYTES }),
              Stream.runDrain(child.stderr),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return Number(exitCode) === 0 && !stdout.truncated ? stdout.text : undefined;
        }).pipe(
          Effect.scoped,
          // A keychain access prompt left unanswered must not hold the scan.
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => undefined),
        );
      });

    const readGeminiFile = (...segments: ReadonlyArray<string>) => {
      const filePath = path.join(input.userHome, ".gemini", ...segments);
      return fileSystem.stat(filePath).pipe(
        Effect.flatMap((info) =>
          info.type === "File" && Number(info.size) <= MAX_VALUE_BYTES
            ? fileSystem.readFileString(filePath)
            : Effect.undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      );
    };

    const readIdeDatabase = (dbPath: string) =>
      fileSystem.exists(dbPath).pipe(
        Effect.orElseSucceed(() => false),
        Effect.flatMap((exists) =>
          !exists
            ? Effect.undefined
            : Effect.sync(() => {
                try {
                  const db = new NodeSqlite.DatabaseSync(dbPath, {
                    readOnly: true,
                    allowExtension: false,
                  });
                  try {
                    db.exec("PRAGMA busy_timeout = 200");
                    const smallPlaceholders = IDE_SMALL_STATE_KEYS.map(() => "?").join(", ");
                    const rows = db
                      .prepare(
                        `SELECT key, value FROM ItemTable WHERE (key IN (${smallPlaceholders}) AND octet_length(value) <= ?) OR (key = ? AND octet_length(value) <= ?)`,
                      )
                      .all(
                        ...IDE_SMALL_STATE_KEYS,
                        MAX_VALUE_BYTES,
                        IDE_LEGACY_STATE_KEY,
                        MAX_LEGACY_IDE_STATE_BYTES,
                      );
                    const items = new Map<string, string>();
                    for (const row of rows) {
                      const key = typeof row["key"] === "string" ? row["key"] : undefined;
                      const rawValue = row["value"];
                      if (key === undefined) continue;
                      const maxBytes =
                        key === IDE_LEGACY_STATE_KEY ? MAX_LEGACY_IDE_STATE_BYTES : MAX_VALUE_BYTES;
                      if (typeof rawValue === "string") {
                        if (Buffer.byteLength(rawValue, "utf8") <= maxBytes)
                          items.set(key, rawValue);
                      } else if (
                        rawValue instanceof Uint8Array &&
                        rawValue.byteLength <= maxBytes
                      ) {
                        try {
                          items.set(key, utf8Decoder.decode(rawValue));
                        } catch {}
                      }
                    }
                    return decodeAntigravityIdeState(items);
                  } finally {
                    try {
                      db.close();
                    } catch {}
                  }
                } catch {
                  return undefined;
                }
              }),
        ),
      );

    const found = new Map<string, AntigravityLocalSignIn>();
    const record = Effect.fnUntraced(function* (
      source: AntigravityLocalAccountSource,
      account: AntigravityAccount | undefined,
    ) {
      if (!account) return;
      const existing = found.get(account.refreshToken);
      if (existing !== undefined) {
        if (!existing.account.email && account.email) {
          found.set(account.refreshToken, {
            ...existing,
            account: { ...existing.account, email: account.email },
          });
        }
        return;
      }
      const hash = yield* digest.digest(
        Digest.sha256,
        new TextEncoder().encode(account.refreshToken),
      );
      found.set(account.refreshToken, {
        id: Hex.encode(hash).slice(0, 32),
        source,
        account,
      });
    });

    const decodeValue = (value: string | undefined) =>
      value === undefined ? undefined : decodeAntigravityLocalSignIn(value);

    for (const value of [
      yield* readKeyring("antigravity"),
      yield* readGeminiFile("antigravity-cli", ANTIGRAVITY_TOKEN_FILE),
      yield* readGeminiFile("antigravity", ANTIGRAVITY_TOKEN_FILE),
      yield* readGeminiFile("jetski-standalone-oauth-token"),
    ]) {
      yield* record("app", decodeValue(value));
    }

    for (const dbPath of antigravityIdeDatabasePaths(
      path,
      input.platform,
      input.userHome,
      input.environment ?? {},
    )) {
      yield* record("ide", yield* readIdeDatabase(dbPath));
    }

    for (const value of [
      yield* readKeyring("antigravity-acp"),
      yield* readGeminiFile("antigravity-acp", ANTIGRAVITY_TOKEN_FILE),
      yield* readGeminiFile("antigravity-acp", "acp_token.json"),
    ]) {
      yield* record("acp", decodeValue(value));
    }

    return [...found.values()];
  },
);
