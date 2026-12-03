import { describe, expect, it } from "vite-plus/test";

import {
  antigravityAccountsFileContents,
  antigravityAccountsFileName,
  parseAntigravityAccountsFile,
} from "./AntigravityAccountTransfer.logic";

describe("AntigravityAccountTransfer.logic", () => {
  it("reads every account and writes a file it can read back", () => {
    const text = JSON.stringify({
      accounts: [
        { email: " first@example.com ", refresh_token: "first-token" },
        { refresh_token: "second-token" },
        { email: "first@example.com", refresh_token: "first-token" },
      ],
    });
    expect(parseAntigravityAccountsFile(text)).toEqual([
      { email: "first@example.com", refreshToken: "first-token" },
      { email: "", refreshToken: "second-token" },
    ]);
    const account = { email: "person@example.com", refreshToken: "token" };
    expect(parseAntigravityAccountsFile(antigravityAccountsFileContents(account))).toEqual([
      account,
    ]);
  });

  it("rejects files without a usable account", () => {
    for (const text of [
      "not json",
      "{}",
      JSON.stringify({ accounts: [] }),
      JSON.stringify({ accounts: [{ email: "person@example.com", refresh_token: "" }] }),
    ]) {
      expect(parseAntigravityAccountsFile(text)).toBeUndefined();
    }
  });

  it("names exports like the files account tools share", () => {
    expect(antigravityAccountsFileName("Person.Name@gmail.com")).toBe(
      "person_name_gmail_com_account.json",
    );
    expect(antigravityAccountsFileName("")).toBe("antigravity_account.json");
  });
});
