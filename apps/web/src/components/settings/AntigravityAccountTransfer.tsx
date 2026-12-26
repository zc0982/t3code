import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AntigravityAccount } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState, type ChangeEvent } from "react";

import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  antigravityAccountsFileContents,
  antigravityAccountsFileName,
  parseAntigravityAccountsFile,
} from "./AntigravityAccountTransfer.logic";
import { SettingsRow } from "./settingsLayout";

function saveTextFile(contents: string, name: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Browsers may start downloading after the click's task; defer revocation.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function AntigravityAccountTransfer({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  onImported,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly onImported?: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const commands = { reportFailure: false, reportDefect: false };
  const importAccount = useAtomCommand(serverEnvironment.antigravityImportAccount, commands);
  const exportAccount = useAtomCommand(serverEnvironment.antigravityExportAccount, commands);
  const fileInput = useRef<HTMLInputElement>(null);
  const [candidates, setCandidates] = useState<ReadonlyArray<AntigravityAccount> | null>(null);
  const [selected, setSelected] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signedIn = provider.auth.status === "authenticated";
  const disabled = pending || !provider.enabled || !provider.installed;
  const accountLabel = (account: AntigravityAccount, index: number) =>
    account.email || gt`Account ${{ number: index + 1 }}`;

  async function run<A>(
    command: () => Promise<AtomCommandResult<A, unknown>>,
    failed: string,
  ): Promise<A | undefined> {
    setPending(true);
    setError(null);
    let value: A | undefined;
    try {
      const result = await command();
      if (result._tag === "Success") value = result.value;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error ? (thrownErrorMessage(failure, m) ?? failure.message) : failed,
        );
      }
    } catch {
      setError(failed);
    }
    setPending(false);
    return value;
  }

  async function importSelected(account: AntigravityAccount, index: number) {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Sign in to Antigravity on ${{ environment: environmentLabel }} as ${{ account: accountLabel(account, index) }}? This replaces the current sign-in and stops running threads that use it.`,
    );
    if (!confirmed) return;
    const imported = await run(
      () => importAccount({ environmentId, input: { instanceId, account } }),
      gt`Could not import the account. Try again.`,
    );
    if (imported) {
      setCandidates(null);
      onImported?.();
    }
  }

  async function chooseFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Clearing lets the same file be chosen again after a failed import.
    event.target.value = "";
    if (!file) return;
    setError(null);
    setCandidates(null);
    const accounts = parseAntigravityAccountsFile(await file.text().catch(() => ""));
    if (!accounts) {
      setError(gt`This file has no Antigravity account. Choose a file with an accounts list.`);
      return;
    }
    if (accounts.length === 1) {
      await importSelected(accounts[0]!, 0);
      return;
    }
    setSelected(0);
    setCandidates(accounts);
  }

  async function exportSignIn() {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Export this Antigravity sign-in? Anyone with the file can use this Google account in Antigravity. Keep it private.`,
    );
    if (!confirmed) return;
    const account = await run(
      () => exportAccount({ environmentId, input: { instanceId } }),
      gt`Could not export the account. Try again.`,
    );
    if (account) {
      saveTextFile(
        antigravityAccountsFileContents(account),
        antigravityAccountsFileName(account.email),
      );
    }
  }

  const candidate = candidates?.[selected];
  return (
    <SettingsRow
      title={gt`Account file`}
      description={gt`Sign in from an exported account file, or export this sign-in to use it elsewhere.`}
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={(event) => void chooseFile(event)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => fileInput.current?.click()}
          >
            <T>Import</T>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || !signedIn}
            onClick={() => void exportSignIn()}
          >
            <T>Export</T>
          </Button>
        </div>
      }
    >
      {candidates && candidate ? (
        <div className="flex flex-wrap items-center gap-2 py-2">
          <Select
            value={String(selected)}
            disabled={disabled}
            onValueChange={(value) => setSelected(Number(value ?? 0))}
          >
            <SelectTrigger size="sm" aria-label={gt`Account to import`} className="w-64">
              <SelectValue>{accountLabel(candidate, selected)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {candidates.map((account, index) => (
                <SelectItem key={account.refreshToken} value={String(index)}>
                  {accountLabel(account, index)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void importSelected(candidate, selected)}
          >
            <T>Import account</T>
          </Button>
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={pending}
            onClick={() => setCandidates(null)}
          >
            <T>Cancel</T>
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="py-2 text-xs text-destructive [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : null}
    </SettingsRow>
  );
}
