import { useAtomValue } from "@effect/atom-react";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import {
  claudeInstanceConfigForScannedAccount,
  type ClaudeCredentialSource,
  type ClaudeScannedAccount,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const CLAUDE_DRIVER = "claudeAgent";
const CLAUDE_DRIVER_KIND = ProviderDriverKind.make(CLAUDE_DRIVER);
const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_DRIVER_KIND);

export type ClaudeScanEnvironment = Pick<
  ProvidersEnvironment,
  "environmentId" | "label" | "providers"
> & {
  readonly config: NonNullable<ProvidersEnvironment["config"]>;
};

function useProviderInstanceMutation(environment: ClaudeScanEnvironment) {
  const m = useMessages();
  const gt = useGT();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(providerInstanceMutation: ProviderInstanceMutation) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await mutate({
      environmentId: environment.environmentId,
      input: { patch: {}, providerInstanceMutation },
    });
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not save the ${{ provider: "Claude" }} account.`,
      );
    }
    return false;
  }
  return { run, pending, error, setError };
}

function claudeSourceLabel(source: ClaudeCredentialSource, gt: ReturnType<typeof useGT>): string {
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

export function ScanClaudeAccounts({
  environment,
  providers,
  divider = false,
}: {
  readonly environment: ClaudeScanEnvironment;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly divider?: boolean;
}) {
  const canScan = useAtomValue(
    serverEnvironment.scanClaudeCredentials.permissionAtom(environment.environmentId),
  );
  if (!canScan) return null;
  return (
    <ScanClaudeAccountsRow environment={environment} providers={providers} divider={divider} />
  );
}

function ScanClaudeAccountsRow({
  environment,
  providers,
  divider,
}: {
  readonly environment: ClaudeScanEnvironment;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly divider: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const scanCommand = useAtomCommand(serverEnvironment.scanClaudeCredentials, {
    reportFailure: false,
    reportDefect: false,
  });
  const adoptCommand = useAtomCommand(serverEnvironment.adoptClaudeCredential, {
    reportFailure: false,
    reportDefect: false,
  });
  const {
    run: runMutation,
    pending: mutationPending,
    error: mutationError,
    setError: setMutationError,
  } = useProviderInstanceMutation(environment);
  const [expanded, setExpanded] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<ReadonlyArray<ClaudeScannedAccount> | null>(null);

  const claudeProviders = providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && provider.setup?.canAuthenticate !== false,
  );
  const busy = scanning || adopting || mutationPending;
  const displayError = error ?? mutationError;

  async function scan() {
    if (busy) return;
    setExpanded(true);
    setScanning(true);
    setError(null);
    setMutationError(null);
    const result = await scanCommand({ environmentId: environment.environmentId, input: {} });
    setScanning(false);
    if (result._tag === "Success") {
      setAccounts(result.value.accounts);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not scan local ${{ provider: "Claude" }} logins.`,
      );
    }
  }

  function addScanned(account: ClaudeScannedAccount) {
    if (busy) return;
    setError(null);
    setMutationError(null);
    const label = account.email ?? account.label;
    const instanceId = ProviderInstanceId.make(
      deriveAvailableInstanceId(
        (candidate) => deriveInstanceId(CLAUDE_DRIVER, candidate) || CLAUDE_DRIVER,
        label,
        new Set([
          DEFAULT_CLAUDE_INSTANCE_ID,
          ...Object.keys(environment.config.settings.providerInstances),
        ]),
      ),
    );
    void runMutation({
      operation: "create",
      instanceId,
      instance: {
        driver: CLAUDE_DRIVER_KIND,
        enabled: true,
        displayName: label,
        config: claudeInstanceConfigForScannedAccount(account),
      },
    }).then((ok) => {
      if (ok) void scan();
    });
  }

  function confirmAdopt(target: ServerProvider, account: ClaudeScannedAccount) {
    if (busy) return;
    const targetName = target.displayName ?? "Claude";
    Dialog.alert(
      gt`Switch ${{ account: targetName }}?`,
      gt`Copies the OAuth login from ${{ path: account.configDir }} into ${{ account: targetName }}, backs up existing credentials, and stops active threads using it. Add as account instead if you want full isolation.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Switch account`,
          onPress: () => {
            void (async () => {
              setAdopting(true);
              setError(null);
              setMutationError(null);
              const result = await adoptCommand({
                environmentId: environment.environmentId,
                input: {
                  targetInstanceId: target.instanceId,
                  sourceConfigDir: account.configDir,
                },
              });
              setAdopting(false);
              if (result._tag === "Success") {
                void scan();
                return;
              }
              if (!isAtomCommandInterrupted(result)) {
                const failure = squashAtomCommandFailure(result);
                setError(
                  failure instanceof Error
                    ? (errorDisplayMessage(failure, m) ?? failure.message)
                    : gt`Could not switch ${{ provider: "Claude" }} credentials.`,
                );
              }
            })();
          },
        },
      ],
    );
  }

  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <ListActionRow
        icon="magnifyingglass"
        label={gt`Scan server logins`}
        description={gt`Discover signed-in ${{ provider: "Claude" }} folders on ${{ environment: environment.label }}.`}
        loading={scanning}
        onPress={() => void scan()}
      />
      {expanded ? (
        <View className="gap-2 px-4 pb-3">
          {displayError ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {displayError}
            </Text>
          ) : null}
          {accounts && accounts.length === 0 ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`No signed-in ${{ provider: "Claude" }} folders were found on ${{ environment: environment.label }}.`}
            </Text>
          ) : null}
          {accounts?.map((account) => {
            const switchTargets = claudeProviders.filter(
              (target) => !account.matchedInstanceIds.includes(target.instanceId),
            );
            const added = account.matchedInstanceIds.length > 0;
            const switchActions: MenuAction[] = switchTargets.map((target) => ({
              id: `switch:${target.instanceId}`,
              title: target.displayName ?? target.instanceId,
            }));
            return (
              <View
                key={account.configDir}
                className="gap-2 rounded-lg border border-border-subtle p-3"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <View className="min-w-0 shrink grow gap-0.5">
                    <Text textRole="body" className="text-foreground" numberOfLines={1}>
                      {account.email ?? account.label}
                    </Text>
                    <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                      {[claudeSourceLabel(account.source, gt), account.configDir].join(" · ")}
                    </Text>
                  </View>
                  <View className="flex-row items-center gap-1.5">
                    {!added ? (
                      <ControlPill
                        variant="pill"
                        label={gt`Add`}
                        disabled={busy}
                        onPress={() => addScanned(account)}
                      />
                    ) : null}
                    {account.hasCredential && switchTargets.length === 1 ? (
                      <ControlPill
                        variant="pill"
                        label={gt`Switch`}
                        disabled={busy}
                        onPress={() => confirmAdopt(switchTargets[0]!, account)}
                      />
                    ) : account.hasCredential && switchTargets.length > 1 ? (
                      <Menu
                        accessible
                        accessibilityRole="button"
                        accessibilityLabel={gt`Switch account`}
                        title={gt`Switch account`}
                        actions={switchActions}
                        onPressAction={({ nativeEvent }) => {
                          if (!nativeEvent.event.startsWith("switch:")) return;
                          const targetId = nativeEvent.event.slice("switch:".length);
                          const target = switchTargets.find(
                            (candidate) => candidate.instanceId === targetId,
                          );
                          if (target) confirmAdopt(target, account);
                        }}
                      >
                        <ControlPill variant="pill" label={gt`Switch`} disabled={busy} />
                      </Menu>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
