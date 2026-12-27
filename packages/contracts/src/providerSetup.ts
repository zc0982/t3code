import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  IsoDateTime,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const ProviderSetupInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type ProviderSetupInput = typeof ProviderSetupInput.Type;

const SetupOperationId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
// Environments supply these and clients open them, so a `javascript:` URL would run as the client.
export const SignInUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(16_384),
  Schema.isPattern(/^https?:\/\//i),
);

export const ProviderAuthMethod = Schema.Struct({
  id: SetupOperationId,
  accountEmail: Schema.optional(TrimmedNonEmptyString),
  canRemove: Schema.optionalKey(Schema.Boolean),
  name: TrimmedNonEmptyString,
  description: Schema.NullOr(Schema.String),
  type: Schema.Literals(["agent", "terminal", "credentials"]),
});
export type ProviderAuthMethod = typeof ProviderAuthMethod.Type;

export const ProviderAuthInteraction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    id: SetupOperationId,
    url: SignInUrl,
    requiresConsent: Schema.Boolean,
    acceptsCallback: Schema.optionalKey(Schema.Boolean),
    // What the user pastes back: the final redirect URL (the default) or a one-time code.
    callbackKind: Schema.optionalKey(Schema.Literals(["url", "code"])),
  }),
  Schema.Struct({
    type: Schema.Literal("deviceCode"),
    id: SetupOperationId,
    url: SignInUrl,
    userCode: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    id: SetupOperationId,
    output: Schema.String.check(Schema.isMaxLength(16_384)),
    outputOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    id: SetupOperationId,
    fields: Schema.Array(
      Schema.Struct({
        name: SetupOperationId,
        label: TrimmedNonEmptyString,
        secret: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(16)),
  }),
  // The computer has no system keychain, so the provider asks before it saves the login in a file.
  Schema.Struct({
    type: Schema.Literal("plaintextStorage"),
    id: SetupOperationId,
  }),
]);
export type ProviderAuthInteraction = typeof ProviderAuthInteraction.Type;

export const ProviderAuthResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    action: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    data: Schema.String.check(Schema.isMaxLength(4_096)),
    // `data` holds one byte per UTF-16 code unit, as in `TerminalWriteInput`.
    binary: Schema.optionalKey(Schema.Boolean),
    size: Schema.optionalKey(
      Schema.Struct({
        cols: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
        rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    values: Schema.Record(SetupOperationId, Schema.String.check(Schema.isMaxLength(16_384))).check(
      Schema.isMaxProperties(16),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("plaintextStorage"),
    allow: Schema.Boolean,
  }),
]);
export type ProviderAuthResponse = typeof ProviderAuthResponse.Type;

export const ProviderAuthStartInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  methodId: Schema.optionalKey(SetupOperationId),
  returnUrl: Schema.optionalKey(Schema.String),
  callbackMode: Schema.optionalKey(Schema.Literals(["server", "client"])),
});
export type ProviderAuthStartInput = typeof ProviderAuthStartInput.Type;

export const ProviderAuthRemoveMethodInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  methodId: SetupOperationId,
});

export const ProviderAuthRespondInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: SetupOperationId,
  interactionId: SetupOperationId,
  response: ProviderAuthResponse,
});
export type ProviderAuthRespondInput = typeof ProviderAuthRespondInput.Type;

export const ProviderAuthState = Schema.Struct({
  instanceId: ProviderInstanceId,
  phase: Schema.Literals([
    "idle",
    "starting",
    "waiting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  flowId: Schema.NullOr(SetupOperationId),
  authorizationUrl: Schema.NullOr(SignInUrl),
  expiresAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(Schema.String),
  // Drop unknown auth methods rather than rejecting the entire state.
  methods: Schema.optionalKey(
    ForwardCompatibleArray(ProviderAuthMethod).check(Schema.isMaxLength(32)),
  ),
  interaction: ForwardCompatibleOptional(Schema.NullOr(ProviderAuthInteraction)),
  credentialOwner: ForwardCompatibleOptional(Schema.Literals(["provider", "t3"])),
});
export type ProviderAuthState = typeof ProviderAuthState.Type;

export const ProviderAuthCompleteInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: SetupOperationId,
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type ProviderAuthCompleteInput = typeof ProviderAuthCompleteInput.Type;

export const ProviderAuthCancelInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: SetupOperationId,
});
export type ProviderAuthCancelInput = typeof ProviderAuthCancelInput.Type;

const ByteCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ProviderInstallState = Schema.Struct({
  driver: ProviderDriverKind,
  operationId: Schema.NullOr(SetupOperationId),
  phase: Schema.Literals([
    "idle",
    "downloading",
    "extracting",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  downloadedBytes: ByteCount,
  totalBytes: Schema.NullOr(ByteCount),
  version: Schema.NullOr(TrimmedNonEmptyString),
  installedVersion: Schema.NullOr(TrimmedNonEmptyString),
  executablePath: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  source: Schema.optionalKey(Schema.NullOr(Schema.Literals(["managed", "local"]))),
  canRemove: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type ProviderInstallState = typeof ProviderInstallState.Type;

export const ProviderInstallCancelInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  operationId: SetupOperationId,
});
export type ProviderInstallCancelInput = typeof ProviderInstallCancelInput.Type;

/** Safe setup failure text. Never include OAuth codes, URLs, or native token data. */
export class ProviderSetupError extends Schema.TaggedError<ProviderSetupError>()(
  "ProviderSetupError",
  {
    instanceId: ProviderInstanceId,
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const ChatGptReconnectProfile = Schema.Struct({
  clientId: Schema.String.check(Schema.isPattern(/^oaiapp_[\w-]+$/u)),
  subject: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  redirectUri: Schema.optionalKey(
    Schema.String.check(
      Schema.isPattern(/^http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4}\/auth\/callback$/u),
    ),
  ),
  connectionLabel: Schema.optionalKey(Schema.String),
  sharingEnabled: Schema.optionalKey(Schema.Boolean),
  idTokenHint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16_384))),
});
export type ChatGptReconnectProfile = typeof ChatGptReconnectProfile.Type;
export const ChatGptTransferredProfile = Schema.Struct({
  registration: ChatGptReconnectProfile,
  credentials: Schema.Struct({
    clientId: Schema.String,
    accessToken: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
    refreshToken: Schema.NullOr(Schema.String.check(Schema.isMaxLength(16_384))),
    idToken: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
    issuer: Schema.String,
    expiresAt: Schema.Finite,
    earliestRefreshAt: Schema.NullOr(Schema.Finite),
    scopes: Schema.Array(Schema.String),
    subject: Schema.String,
    email: Schema.NullOr(Schema.String),
  }),
});
export type ChatGptTransferredProfile = typeof ChatGptTransferredProfile.Type;
export const ChatGptReconnectProfileInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  methodId: Schema.String,
});
export const ChatGptImportProfileInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  profile: ChatGptTransferredProfile,
});
export const ChatGptHandoffInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  environmentId: EnvironmentId,
  attemptId: Schema.String.check(Schema.isMaxLength(128)),
  returnUrl: Schema.String.check(Schema.isMaxLength(4_096)),
  profile: Schema.NullOr(ChatGptReconnectProfile),
});
export type ChatGptHandoffInput = typeof ChatGptHandoffInput.Type;
export const ChatGptHandoffState = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("auth"), state: ProviderAuthState }),
  Schema.Struct({ phase: Schema.Literal("finished"), profile: ChatGptTransferredProfile }),
]);
export type ChatGptHandoffState = typeof ChatGptHandoffState.Type;

/** A Google account an Antigravity instance signs in with; the refresh token is the credential. */
export const AntigravityAccount = Schema.Struct({
  email: Schema.String.check(Schema.isMaxLength(320)),
  refreshToken: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type AntigravityAccount = typeof AntigravityAccount.Type;
export const AntigravityImportAccountInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  account: AntigravityAccount,
});
export type AntigravityImportAccountInput = typeof AntigravityImportAccountInput.Type;

/** Where Antigravity keeps a sign-in on its host: "app" is shared by the Antigravity app and CLI; "ide" by the VS Code-based Antigravity IDE; "acp" by editor integrations. */
export const AntigravityLocalAccountSource = Schema.Literals(["app", "ide", "acp"]);
export type AntigravityLocalAccountSource = typeof AntigravityLocalAccountSource.Type;
/** A Google sign-in found on the server's machine; its credential never leaves the server. */
export const AntigravityLocalAccount = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** Empty when the stored sign-in does not name its account. */
  email: Schema.String.check(Schema.isMaxLength(320)),
  source: AntigravityLocalAccountSource,
  /** Already this instance's sign-in. */
  current: Schema.Boolean,
});
export type AntigravityLocalAccount = typeof AntigravityLocalAccount.Type;
export const AntigravityScanLocalAccountsResult = Schema.Struct({
  accounts: ForwardCompatibleArray(AntigravityLocalAccount),
});
export type AntigravityScanLocalAccountsResult = typeof AntigravityScanLocalAccountsResult.Type;
export const AntigravityImportLocalAccountInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  accountId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type AntigravityImportLocalAccountInput = typeof AntigravityImportLocalAccountInput.Type;

export const ClaudeCredentialSource = Schema.Literals(["default", "orca", "t3Shadow", "custom"]);
export type ClaudeCredentialSource = typeof ClaudeCredentialSource.Type;

export const ClaudeScannedAccount = Schema.Struct({
  configDir: TrimmedNonEmptyString,
  source: ClaudeCredentialSource,
  label: TrimmedNonEmptyString,
  email: Schema.NullOr(TrimmedNonEmptyString),
  displayName: Schema.NullOr(TrimmedNonEmptyString),
  orgId: Schema.NullOr(TrimmedNonEmptyString),
  orgName: Schema.NullOr(TrimmedNonEmptyString),
  planTier: Schema.NullOr(TrimmedNonEmptyString),
  sharesDefaultProjects: Schema.Boolean,
  hasCredential: Schema.Boolean,
  matchedInstanceIds: Schema.Array(ProviderInstanceId),
});
export type ClaudeScannedAccount = typeof ClaudeScannedAccount.Type;

export const ClaudeScanCredentialsInput = Schema.Struct({
  extraConfigDir: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ClaudeScanCredentialsInput = typeof ClaudeScanCredentialsInput.Type;

export const ClaudeScanCredentialsResult = Schema.Struct({
  accounts: Schema.Array(ClaudeScannedAccount),
});
export type ClaudeScanCredentialsResult = typeof ClaudeScanCredentialsResult.Type;

export const ClaudeAdoptCredentialInput = Schema.Struct({
  targetInstanceId: ProviderInstanceId,
  sourceConfigDir: TrimmedNonEmptyString,
});
export type ClaudeAdoptCredentialInput = typeof ClaudeAdoptCredentialInput.Type;

export const ClaudeAdoptCredentialResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  email: Schema.NullOr(TrimmedNonEmptyString),
  backedUp: Schema.Boolean,
});
export type ClaudeAdoptCredentialResult = typeof ClaudeAdoptCredentialResult.Type;

export function claudeInstanceConfigForScannedAccount(
  account: Pick<ClaudeScannedAccount, "source" | "configDir">,
): Record<string, unknown> {
  return account.source === "default"
    ? { homeMode: "direct" }
    : { homePath: account.configDir, homeMode: "direct" };
}
