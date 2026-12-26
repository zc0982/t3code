import type { AntigravityAccount } from "@t3tools/contracts/providerSetup";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// The account file format other Antigravity account tools import and export.
const AccountsFile = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      email: Schema.optional(Schema.String),
      refresh_token: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
    }),
  ),
});
const decodeAccountsFile = Schema.decodeUnknownOption(Schema.fromJsonString(AccountsFile));

/** Undefined when the text is not an account file or lists no accounts. */
export function parseAntigravityAccountsFile(
  text: string,
): ReadonlyArray<AntigravityAccount> | undefined {
  const accounts = Option.match(decodeAccountsFile(text), {
    onNone: () => [],
    onSome: (file) => file.accounts,
  });
  if (accounts.length === 0) return undefined;
  // A token listed twice is one account.
  const byToken = new Map(
    accounts.map((account) => [
      account.refresh_token,
      { email: account.email?.trim() ?? "", refreshToken: account.refresh_token },
    ]),
  );
  return [...byToken.values()];
}

export function antigravityAccountsFileContents(account: AntigravityAccount): string {
  return `${JSON.stringify(
    { accounts: [{ email: account.email, refresh_token: account.refreshToken }] },
    null,
    2,
  )}\n`;
}

export function antigravityAccountsFileName(email: string): string {
  const stem = email
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return `${stem || "antigravity"}_account.json`;
}
