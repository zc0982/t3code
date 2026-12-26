import { useContext, useEffect, useRef, useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  claudeInstanceConfigForScannedAccount,
  type ClaudeAdoptCredentialResult,
  type ClaudeCredentialSource,
  type ClaudeScannedAccount,
} from "@t3tools/contracts/providerSetup";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { AlertTriangleIcon, FolderSearchIcon } from "lucide-react";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

interface ClaudeScannedAccountsDialogProps {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly targetInstanceId?: ProviderInstanceId | undefined;
  readonly canAdopt?: boolean | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAccountAdded?: ((instanceId: ProviderInstanceId) => void) | undefined;
  readonly onAccountAdopted?: ((result: ClaudeAdoptCredentialResult) => void) | undefined;
}

export function ClaudeScannedAccountsDialog(props: ClaudeScannedAccountsDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? <ClaudeScannedAccountsDialogBody {...props} /> : null}
    </Dialog>
  );
}

function sourceBadgeText(source: ClaudeCredentialSource, gt: ReturnType<typeof useGT>): string {
  switch (source) {
    case "default":
      return gt({ context: "Claude config directory source badge" })`Default`;
    case "orca":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- third-party product proper noun
      return "Orca";
    case "t3Shadow":
      return gt({ context: "Claude shadow home source badge" })`T3 shadow`;
    case "custom":
      return gt({ context: "Claude config directory source badge" })`Custom`;
  }
}

function ClaudeScannedAccountsDialogBody({
  environmentId,
  environmentLabel,
  targetInstanceId,
  canAdopt = false,
  onOpenChange,
  onAccountAdded,
  onAccountAdopted,
}: ClaudeScannedAccountsDialogProps) {
  const m = useMessages();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const settings = useEnvironmentSettings(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const scanCredentials = useAtomCommand(serverEnvironment.scanClaudeCredentials, {
    reportFailure: false,
    reportDefect: false,
  });
  const adoptCredential = useAtomCommand(serverEnvironment.adoptClaudeCredential, {
    reportFailure: false,
    reportDefect: false,
  });

  const [accounts, setAccounts] = useState<ReadonlyArray<ClaudeScannedAccount> | null>(null);
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [extraConfigDir, setExtraConfigDir] = useState("");
  const [confirmAdoptDir, setConfirmAdoptDir] = useState<string | null>(null);
  const [adoptingDir, setAdoptingDir] = useState<string | null>(null);
  const [addingDir, setAddingDir] = useState<string | null>(null);
  const scanSeqRef = useRef(0);

  const performScan = async (overrideExtraDir?: string) => {
    const seq = ++scanSeqRef.current;
    const trimmed = (overrideExtraDir ?? extraConfigDir).trim();
    const result = await scanCredentials({
      environmentId,
      input: trimmed.length > 0 ? { extraConfigDir: trimmed } : {},
    });
    if (seq !== scanSeqRef.current) return;
    setScanning(false);
    if (result._tag === "Success") {
      setAccounts(result.value.accounts);
      setScanError(null);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setScanError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Could not scan local Claude logins.`,
      );
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scans host Claude directories when the dialog opens
  useEffect(() => {
    const seq = scanSeqRef.current + 1;
    scanSeqRef.current = seq;
    void runAtomCommand(
      registry,
      serverEnvironment.scanClaudeCredentials,
      { environmentId, input: {} },
      { reportFailure: false, reportDefect: false },
    ).then((result) => {
      if (seq !== scanSeqRef.current) return;
      setScanning(false);
      if (result._tag === "Success") {
        setAccounts(result.value.accounts);
        setScanError(null);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setScanError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : m(msg("Could not scan local Claude logins.")),
        );
      }
    });
    return () => {
      scanSeqRef.current += 1;
    };
  }, [environmentId, m, registry]);

  const triggerRescan = (overrideExtraDir?: string) => {
    setScanning(true);
    setScanError(null);
    setActionError(null);
    void performScan(overrideExtraDir);
  };

  const existingIds = new Set([
    "codex",
    "claudeAgent",
    ...Object.keys(settings.providerInstances ?? {}),
  ]);
  const busy = scanning || adoptingDir !== null || addingDir !== null;

  const handleAddAccount = async (account: ClaudeScannedAccount) => {
    if (busy || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setAddingDir(account.configDir);
    setActionError(null);
    const label = account.email ?? account.label;
    const newInstanceId = ProviderInstanceId.make(
      deriveAvailableInstanceId(
        (candidate) => deriveInstanceId(CLAUDE_DRIVER_KIND, candidate) || CLAUDE_DRIVER_KIND,
        label,
        existingIds,
      ),
    );
    const nextInstance: ProviderInstanceConfig = {
      driver: CLAUDE_DRIVER_KIND,
      enabled: true,
      displayName: label,
      config: claudeInstanceConfigForScannedAccount(account),
    };
    const result = await persistProviderInstance({
      operation: "create",
      instanceId: newInstanceId,
      instance: nextInstance,
    });
    setAddingDir(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      const message =
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Could not add this Claude account.`;
      setActionError(message);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Claude account added`,
      description: gt`Mounted ${{ account: label }} as a separate Claude instance.`,
    });
    onAccountAdded?.(newInstanceId);
    onOpenChange(false);
  };

  const handleAdoptAccount = async (account: ClaudeScannedAccount) => {
    if (
      !targetInstanceId ||
      busy ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope)
    ) {
      return;
    }
    setAdoptingDir(account.configDir);
    setActionError(null);
    const result = await adoptCredential({
      environmentId,
      input: {
        targetInstanceId,
        sourceConfigDir: account.configDir,
      },
    });
    setAdoptingDir(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      if (!isAtomCommandInterrupted(result)) {
        setActionError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Could not switch Claude credentials.`,
        );
      }
      return;
    }
    setConfirmAdoptDir(null);
    toastManager.add({
      type: "success",
      title: gt`Claude account switched`,
      description: result.value.email
        ? gt`Switched to ${{ account: result.value.email }}.`
        : gt`Updated credentials for this Claude instance.`,
    });
    onAccountAdopted?.(result.value);
    onOpenChange(false);
  };

  return (
    <DialogPopup className="max-w-2xl" showCloseButton={adoptingDir === null && addingDir === null}>
      <DialogHeader>
        <DialogTitle>
          <T>Local Claude accounts</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Discovered Claude logins on <Var>{environmentLabel}</Var>. Add an existing folder as its
            own account without duplicating tokens, or switch credentials on the selected instance.
          </T>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            triggerRescan();
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              aria-label={gt`Additional Claude config folder path`}
              size="sm"
              placeholder={gt`Optional folder to check, e.g. ~/.claude-work`}
              value={extraConfigDir}
              disabled={busy}
              onChange={(event) => setExtraConfigDir(event.target.value)}
            />
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>
            <FolderSearchIcon />
            <T>Scan folder</T>
          </Button>
        </form>

        {scanError ? (
          <Alert variant="error">
            <AlertDescription>{scanError}</AlertDescription>
          </Alert>
        ) : null}

        {actionError ? (
          <Alert variant="error">
            <AlertDescription>{actionError}</AlertDescription>
          </Alert>
        ) : null}

        {scanning && accounts === null ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <span>
              <T>Scanning local Claude configurations…</T>
            </span>
          </div>
        ) : accounts && accounts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
            <T>
              No signed-in Claude directories were found automatically. Enter a custom{" "}
              <code className="font-mono text-xs text-foreground">CLAUDE_CONFIG_DIR</code> path
              above to check it.
            </T>
          </div>
        ) : accounts ? (
          <div className="space-y-2.5">
            {accounts.map((account) => {
              const isCurrentTarget =
                targetInstanceId !== undefined &&
                account.matchedInstanceIds.includes(targetInstanceId);
              const isAlreadyAdded = account.matchedInstanceIds.length > 0;
              const canShowSwitch =
                targetInstanceId !== undefined &&
                canAdopt &&
                account.hasCredential &&
                !isCurrentTarget &&
                canManageProviders;
              const confirmingThis = confirmAdoptDir === account.configDir;
              const titleText = account.email ?? account.label;

              return (
                <div
                  key={account.configDir}
                  className="space-y-2 rounded-lg border border-border bg-card p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {titleText}
                        </span>
                        {account.orgName ? (
                          <span className="truncate text-xs text-muted-foreground">
                            · {account.orgName}
                          </span>
                        ) : null}
                        <Badge variant="outline" size="sm">
                          {sourceBadgeText(account.source, gt)}
                        </Badge>
                        {account.planTier ? (
                          <Badge variant="secondary" size="sm">
                            {account.planTier}
                          </Badge>
                        ) : null}
                        {account.sharesDefaultProjects ? (
                          <Badge variant="outline" size="sm">
                            <T>Shared history</T>
                          </Badge>
                        ) : null}
                        {isCurrentTarget ? (
                          <Badge variant="success" size="sm">
                            {gt({ context: "currently selected account" })`Current`}
                          </Badge>
                        ) : isAlreadyAdded ? (
                          <Badge variant="outline" size="sm">
                            {gt({ context: "account already configured" })`Added`}
                          </Badge>
                        ) : null}
                        {!account.hasCredential ? (
                          <Badge variant="warning" size="sm">
                            <T>No local token</T>
                          </Badge>
                        ) : null}
                      </div>
                      <p className="break-all font-mono text-xs text-muted-foreground">
                        {account.configDir}
                      </p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {!isAlreadyAdded && canManageProviders ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleAddAccount(account)}
                        >
                          {addingDir === account.configDir ? <Spinner size="xs" /> : null}
                          <T>Add as account</T>
                        </Button>
                      ) : null}
                      {canShowSwitch && !confirmingThis ? (
                        <Button
                          size="xs"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => setConfirmAdoptDir(account.configDir)}
                        >
                          <T>Switch this account</T>
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {confirmingThis ? (
                    <Alert variant="warning" size="compact">
                      <AlertTriangleIcon />
                      <AlertDescription>
                        <p>
                          <T>
                            This copies credentials from{" "}
                            <code className="font-mono text-foreground">
                              <Var>{account.configDir}</Var>
                            </code>{" "}
                            into this instance, backs up existing credentials, preserves MCP OAuth
                            and project settings, and stops active Claude sessions on this instance.
                            Both directories share the OAuth refresh token until either rotates; use
                            “Add as account” instead if you want full isolation.
                          </T>
                        </p>
                        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => setConfirmAdoptDir(null)}
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            size="xs"
                            variant="default"
                            disabled={busy}
                            onClick={() => void handleAdoptAccount(account)}
                          >
                            {adoptingDir === account.configDir ? <Spinner size="xs" /> : null}
                            <T>Confirm switch</T>
                          </Button>
                        </div>
                      </AlertDescription>
                    </Alert>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </DialogPanel>

      <DialogFooter>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => triggerRescan()}>
          {scanning ? <Spinner size="xs" /> : null}
          <T>Rescan</T>
        </Button>
        <Button
          size="sm"
          disabled={adoptingDir !== null || addingDir !== null}
          onClick={() => onOpenChange(false)}
        >
          <T>Close</T>
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}
