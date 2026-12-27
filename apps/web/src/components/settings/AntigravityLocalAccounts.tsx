import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AntigravityLocalAccount } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow } from "./settingsLayout";

export function AntigravityLocalAccounts({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  installed,
  busy,
  mayHoldSignIn,
  authRevision,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly installed: boolean;
  readonly busy: boolean;
  readonly mayHoldSignIn: boolean;
  readonly authRevision: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const canScan = useAtomValue(
    serverEnvironment.antigravityScanLocalAccounts.permissionAtom(environmentId),
  );
  const canImport = useAtomValue(
    serverEnvironment.antigravityImportLocalAccount.permissionAtom(environmentId),
  );
  const commands = { reportFailure: false, reportDefect: false };
  const scan = useAtomCommand(serverEnvironment.antigravityScanLocalAccounts, commands);
  const importAccount = useAtomCommand(serverEnvironment.antigravityImportLocalAccount, commands);
  const [scanState, setScanState] = useState<{
    readonly accounts: ReadonlyArray<AntigravityLocalAccount>;
    readonly authRevision: string;
  } | null>(null);
  // "scan", or the id of the account being imported.
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const unavailable = busy || pending !== null || !provider.enabled || !installed;
  const scanDisabled = unavailable || !canScan;
  const importDisabled = unavailable || !canImport;
  const accounts = scanState?.accounts ?? null;
  const showCurrent = mayHoldSignIn && scanState?.authRevision === authRevision;
  const accountLabel = (account: AntigravityLocalAccount) =>
    account.email || gt`Google account without a saved email`;
  const sourceLabel = (account: AntigravityLocalAccount) => {
    switch (account.source) {
      case "app":
        return gt`Antigravity app and CLI`;
      case "ide":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- third-party product proper noun
        return "Antigravity IDE";
      case "acp":
        return gt`Editor integrations`;
    }
  };

  async function run<A>(
    task: string,
    command: () => Promise<AtomCommandResult<A, unknown>>,
    failed: string,
  ): Promise<A | undefined> {
    setPending(task);
    setError(null);
    const settled = await settlePromise(command);
    setPending(null);
    if (settled._tag === "Failure") {
      setError(failed);
      return undefined;
    }
    const result = settled.value;
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error ? (thrownErrorMessage(failure, m) ?? failure.message) : failed,
      );
    }
    return undefined;
  }

  async function scanAccounts() {
    const scannedRevision = authRevision;
    const result = await run(
      "scan",
      () => scan({ environmentId, input: { instanceId } }),
      gt`Could not look for accounts. Try again.`,
    );
    if (result) setScanState({ accounts: result.accounts, authRevision: scannedRevision });
  }

  async function importSelected(account: AntigravityLocalAccount) {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Sign in to Antigravity on ${{ environment: environmentLabel }} as ${{ account: accountLabel(account) }}? This replaces the current sign-in and stops running threads that use it.`,
    );
    if (!confirmed) return;
    const imported = await run(
      account.id,
      () => importAccount({ environmentId, input: { instanceId, accountId: account.id } }),
      gt`Could not sign in with this account. Try again.`,
    );
    if (imported) {
      setScanState((current) =>
        current
          ? {
              authRevision: current.authRevision,
              accounts: current.accounts.map((candidate) => ({
                ...candidate,
                current: candidate.id === account.id,
              })),
            }
          : null,
      );
    }
  }

  return (
    <SettingsRow
      title={gt`Accounts on this machine`}
      description={gt`Use a Google account already signed in to the Antigravity app, CLI, or an editor on ${{ environment: environmentLabel }}.`}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={scanDisabled}
          onClick={() => void scanAccounts()}
        >
          {pending === "scan" ? <Spinner className="size-3.5" /> : null}
          {accounts ? <T>Scan again</T> : <T>Find accounts</T>}
        </Button>
      }
    >
      {accounts && accounts.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">
          {gt`No signed-in Antigravity accounts found on ${{ environment: environmentLabel }}. Sign in to the Antigravity app or CLI there first.`}
        </p>
      ) : null}
      {accounts && accounts.length > 0 ? (
        <ul className="grid gap-1.5 py-2">
          {accounts.map((account) => (
            <li
              key={account.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <span className="truncate text-sm text-foreground">{accountLabel(account)}</span>
                <Badge variant="outline" size="sm">
                  {sourceLabel(account)}
                </Badge>
              </div>
              {showCurrent && account.current ? (
                <Badge variant="success" size="sm">
                  <T>In use</T>
                </Badge>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={importDisabled}
                  onClick={() => void importSelected(account)}
                >
                  {pending === account.id ? <Spinner className="size-3.5" /> : null}
                  <T>Use this account</T>
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p role="alert" className="py-2 text-xs text-destructive [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}
    </SettingsRow>
  );
}
