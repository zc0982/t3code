import type { AntigravityAccount } from "@t3tools/contracts/providerSetup";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Only Google account sign-ins ("consumer") hold a refresh token another machine can reuse.
const CONSUMER_AUTH_METHOD = "consumer";

const StoredSignIn = Schema.Struct({
  token: Schema.Struct({ refresh_token: Schema.NonEmptyString }),
  auth_method: Schema.optional(Schema.String),
  id_token_email: Schema.optional(Schema.String),
});
const decodeStoredSignIn = Schema.decodeUnknownOption(Schema.fromJsonString(StoredSignIn));

/** agy refreshes the missing access token and rewrites the file on its first request. */
export function encodeAntigravityStoredSignIn(account: AntigravityAccount): string {
  return `${JSON.stringify({
    token: { refresh_token: account.refreshToken, token_type: "Bearer" },
    auth_method: CONSUMER_AUTH_METHOD,
    id_token_email: account.email,
  })}\n`;
}

export function decodeAntigravityStoredSignIn(contents: string): AntigravityAccount | undefined {
  return decodeStoredSignIn(contents).pipe(
    Option.filter(
      (stored) => (stored.auth_method ?? CONSUMER_AUTH_METHOD) === CONSUMER_AUTH_METHOD,
    ),
    Option.map((stored) => ({
      email: stored.id_token_email ?? "",
      refreshToken: stored.token.refresh_token,
    })),
    Option.getOrUndefined,
  );
}
