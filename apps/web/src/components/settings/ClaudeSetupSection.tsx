import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";

import { managedInstanceLocks } from "@t3tools/client-runtime/provider-instance-settings";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ClaudeScannedAccountsDialog } from "./ClaudeScannedAccountsDialog";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { ProviderSetupSection } from "./ProviderSetupSection";
import { SettingsRow } from "./settingsLayout";

const CLAUDE_DRIVER_KIND = ProviderDriverKind.make("claudeAgent");

interface ClaudeSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly provider: ServerProvider | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly onSelectInstance: (instanceId: ProviderInstanceId) => void;
}

function readConfiguredShadowHomePath(config: unknown): string {
  if (config === null || typeof config !== "object") return "";
  const value = (config as Record<string, unknown>).shadowHomePath;
  return typeof value === "string" ? value.trim() : "";
}

export function ClaudeSetupSection({
  environmentId,
  environmentLabel,
  instanceId,
  instance,
  provider,
  enabled,
  readOnly,
  onSelectInstance,
}: ClaudeSetupSectionProps) {
  const gt = useGT();
  const m = useMessages();
  const managedPolicy = useManagedPolicy(environmentId);
  const canScan = useAtomValue(
    serverEnvironment.scanClaudeCredentials.permissionAtom(environmentId),
  );
  const [scanOpen, setScanOpen] = useState(false);

  const instanceLocks = managedInstanceLocks(managedPolicy, CLAUDE_DRIVER_KIND, m);
  const scanAllowed =
    !readOnly && canScan && isManagedDriverAllowed(managedPolicy, CLAUDE_DRIVER_KIND);
  const canAdopt =
    provider?.setup?.canAuthenticate !== false &&
    !instanceLocks?.configKeys.has("homePath") &&
    !instanceLocks?.configKeys.has("shadowHomePath") &&
    !instanceLocks?.configKeys.has("homeMode");
  const resolvedShadowHome = provider?.runtimePaths?.shadowHomePath ?? null;
  const hasExplicitShadowHome = readConfiguredShadowHomePath(instance.config).length > 0;

  return (
    <>
      {provider?.setup?.canInstall ? (
        <ProviderSetupSection
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={provider}
          enabled={enabled}
          readOnly={readOnly}
          displayName="Claude Code"
        />
      ) : provider?.setup?.canAuthenticate ? (
        <ProviderAuthenticationSection
          key={`${environmentId}:${instanceId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={provider}
          readOnly={readOnly}
        />
      ) : null}
      {provider?.setup?.canAuthenticate === false ? (
        <SettingsRow
          title={gt`Account`}
          description={gt`Using external API credentials. Remove custom API endpoint or key overrides to sign in with Anthropic.`}
        />
      ) : null}

      <SettingsRow
        title={gt`Local accounts`}
        description={gt`Scan Claude logins saved on this machine to add another account or switch this instance.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!scanAllowed}
            onClick={() => setScanOpen(true)}
          >
            <T>Scan local accounts</T>
          </Button>
        }
      />

      {resolvedShadowHome && !hasExplicitShadowHome ? (
        <SettingsRow
          title={gt`Managed shadow home`}
          description={gt`Auto-managed account directory sharing sessions, skills, plugins, and settings with your main Claude folder.`}
          control={
            <div className="w-full sm:w-80">
              <Input
                aria-label={gt`Claude shadow home path`}
                value={resolvedShadowHome}
                title={resolvedShadowHome}
                disabled
              />
            </div>
          }
        />
      ) : null}

      <ClaudeScannedAccountsDialog
        open={scanOpen}
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        targetInstanceId={instanceId}
        canAdopt={canAdopt}
        onOpenChange={setScanOpen}
        onAccountAdded={onSelectInstance}
      />
    </>
  );
}
