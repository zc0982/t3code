import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import { useMessages, useGT } from "gt-react-native";
import type { MenuAction } from "@react-native-menu/menu";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  claudeInstanceConfigForScannedAccount,
  isManagedSettingPath,
  ProviderDriverKind,
  ProviderInstanceId,
  type ClaudeCredentialSource,
  type ClaudeScannedAccount,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import { useRef, useState } from "react";
import { TextInput, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  CLAUDE_DRIVER,
  claudeConfigDir,
  DEFAULT_CLAUDE_INSTANCE_ID,
  planClaudeAccountSave,
  type ClaudeAccountDraft,
} from "./claude-accounts";
import type { SettingsTarget } from "./settings-environment-filter";

export function useProviderInstanceMutation(environment: SettingsTarget) {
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

export function ClaudeAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const { run, pending, error } = useProviderInstanceMutation(environment);
  const instance = environment.serverConfig.settings.providerInstances[provider.instanceId];
  const configDir = claudeConfigDir(instance);
  const name = provider.displayName ?? "Claude";
  const status = !provider.enabled
    ? gt`Turned off`
    : provider.auth.status === "authenticated"
      ? gt`Signed in`
      : provider.auth.status === "unauthenticated"
        ? gt`Not signed in`
        : isProviderCheckPending(provider)
          ? gt`Checking…`
          : !provider.installed
            ? gt`Not installed`
            : null;
  const removable =
    provider.instanceId !== DEFAULT_CLAUDE_INSTANCE_ID &&
    !isManagedSettingPath(
      environment.serverConfig.managedPolicy,
      `providerInstances.${provider.instanceId}`,
    );
  const actions: MenuAction[] = [
    { id: "edit", title: gt`Edit`, image: "pencil" },
    ...(removable
      ? [
          {
            id: "remove",
            title: gt`Remove`,
            image: "trash",
            attributes: { destructive: true },
          } satisfies MenuAction,
        ]
      : []),
  ];
  function remove() {
    Dialog.alert(
      gt`Remove ${{ account: name }}?`,
      gt`It leaves the model picker on ${{ environment: environment.label }}. The config folder and its sign-in stay on the server.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void run({ operation: "remove", instanceId: provider.instanceId });
          },
        },
      ],
    );
  }
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View className="min-h-16 flex-row items-center gap-3 px-4 py-3">
        <ProviderIcon provider={provider.driver} size={22} />
        <View className="min-w-0 shrink grow gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {name}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {[name === "Claude" ? null : "Claude", status, configDir || gt`Default config folder`]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {editing ? null : (
          <Menu
            accessible
            accessibilityRole="button"
            accessibilityLabel={gt`${{ account: name }} options`}
            title={name}
            actions={actions}
            onPressAction={({ nativeEvent }) => {
              if (pending) return;
              if (nativeEvent.event === "edit") setEditing(true);
              else if (nativeEvent.event === "remove") remove();
            }}
          >
            <ControlPill
              icon="ellipsis"
              accessibilityLabel={gt`${{ account: name }} options`}
              disabled={pending}
            />
          </Menu>
        )}
      </View>
      {editing ? (
        <ClaudeAccountForm
          environment={environment}
          instanceId={provider.instanceId}
          initial={{ name: instance?.displayName ?? "", configDir }}
          onDone={() => setEditing(false)}
        />
      ) : error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export function AddClaudeAccount({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  return (
    <View className="border-t border-border-subtle">
      {adding ? (
        <ClaudeAccountForm
          environment={environment}
          instanceId={null}
          initial={{ name: "", configDir: "" }}
          onDone={() => setAdding(false)}
        />
      ) : (
        <ListActionRow
          icon="plus"
          label={gt`Add ${{ provider: "Claude" }} account`}
          description={gt`Create an isolated ${{ provider: "Claude" }} account or point at an existing ${{ provider: "Claude" }} folder on this server.`}
          onPress={() => setAdding(true)}
        />
      )}
    </View>
  );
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
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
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
          ...Object.keys(environment.serverConfig.settings.providerInstances),
        ]),
      ),
    );
    void runMutation({
      operation: "create",
      instanceId,
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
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
    <View className="border-t border-border-subtle">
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

export function ClaudeAccountForm({
  environment,
  instanceId,
  initial,
  onDone,
}: {
  readonly environment: SettingsTarget;
  readonly instanceId: ProviderInstanceId | null;
  readonly initial: ClaudeAccountDraft;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [draft, setDraft] = useState(initial);
  const { run, pending, error, setError } = useProviderInstanceMutation(environment);
  function save() {
    const plan = planClaudeAccountSave(
      {
        providerInstances: environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        instanceId,
        draft,
      },
      m,
    );
    if ("error" in plan) {
      setError(plan.error);
      return;
    }
    void run(plan.mutation).then((saved) => {
      if (saved) onDone();
    });
  }
  function field(key: keyof ClaudeAccountDraft, label: string, placeholder: string) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!pending}
        value={draft[key]}
        onChangeText={(value) => setDraft((current) => ({ ...current, [key]: value }))}
      />
    );
  }
  return (
    <View className="gap-2 px-4 py-3">
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Leave the folder blank to create a new isolated sign-in sharing sessions and settings, or enter an existing ${{ variable: "CLAUDE_CONFIG_DIR" }} path on ${{ environment: environment.label }}.`}
      </Text>
      {field("name", gt`Account name`, gt`Name, e.g. Work`)}
      {field(
        "configDir",
        gt`${{ provider: "Claude" }} config folder`,
        gt`Config folder (optional), e.g. ${{ path: "~/.claude-work" }}`,
      )}
      {error ? (
        <Text accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <View className="flex-row justify-end gap-2">
        <ControlPill variant="pill" label={gt`Cancel`} disabled={pending} onPress={onDone} />
        <ControlPill
          variant="primary"
          label={instanceId === null ? gt`Add` : gt`Save`}
          disabled={pending}
          onPress={save}
        />
      </View>
    </View>
  );
}
