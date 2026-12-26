import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ClaudeAdoptCredentialResult,
  ClaudeScannedAccount,
  ClaudeScanCredentialsResult,
} from "@t3tools/contracts/providerSetup";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const setup = vi.hoisted(() => ({
  scan: vi.fn<
    (arg: {
      environmentId: EnvironmentId;
      input: { extraConfigDir?: string };
    }) => Promise<{ _tag: "Success"; value: ClaudeScanCredentialsResult }>
  >(),
  adopt:
    vi.fn<
      (arg: {
        environmentId: EnvironmentId;
        input: { targetInstanceId: ProviderInstanceId; sourceConfigDir: string };
      }) => Promise<{ _tag: "Success"; value: ClaudeAdoptCredentialResult }>
    >(),
  persist: vi.fn(async () => ({ _tag: "Success" as const })),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scanClaudeCredentials: setup.scan as never,
      adoptClaudeCredential: setup.adopt as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((
    _registry: unknown,
    command: (arg: unknown) => Promise<unknown>,
    input: unknown,
  ) => command(input)) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ providerInstances: {} })) as never,
  usePersistEnvironmentProviderInstanceMutation: (() => setup.persist) as never,
}));

import { ClaudeScannedAccountsDialog } from "./ClaudeScannedAccountsDialog";

const environmentId = EnvironmentId.make("local");
const targetInstanceId = ProviderInstanceId.make("claudeAgent");

const defaultAccount: ClaudeScannedAccount = {
  configDir: "/Users/test/.claude",
  source: "default",
  label: "Default (~/.claude)",
  email: "primary@example.com",
  displayName: "Primary User",
  orgId: "org-1",
  orgName: "Primary Org",
  planTier: "max",
  sharesDefaultProjects: true,
  hasCredential: true,
  matchedInstanceIds: [targetInstanceId],
};

const orcaAccount: ClaudeScannedAccount = {
  configDir: "/Users/test/Library/Application Support/orca/claude-profiles/prof-123/home",
  source: "orca",
  label: "Orca (prof-123)",
  email: "orca@example.com",
  displayName: "Orca Account",
  orgId: "org-2",
  orgName: "Orca Org",
  planTier: "pro",
  sharesDefaultProjects: true,
  hasCredential: true,
  matchedInstanceIds: [],
};

function resetSetupMocks() {
  vi.clearAllMocks();
  setup.scan.mockResolvedValue({
    _tag: "Success",
    value: { accounts: [defaultAccount, orcaAccount] },
  });
  setup.adopt.mockResolvedValue({
    _tag: "Success",
    value: {
      instanceId: targetInstanceId,
      email: orcaAccount.email,
      backedUp: true,
    },
  });
  setup.persist.mockResolvedValue({ _tag: "Success" as const });
}

describe("ClaudeScannedAccountsDialog", () => {
  it("renders scanned accounts and mounts an Orca profile via Add as account", async () => {
    resetSetupMocks();
    const onAccountAdded = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ClaudeScannedAccountsDialog
          open={true}
          environmentId={environmentId}
          environmentLabel="This device"
          targetInstanceId={targetInstanceId}
          canAdopt={true}
          onOpenChange={onOpenChange}
          onAccountAdded={onAccountAdded}
        />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("primary@example.com")).toBeVisible();
    await expect.element(page.getByText("orca@example.com")).toBeVisible();
    await expect.element(page.getByText("Orca", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Current", { exact: true })).toBeVisible();
    await expect.element(page.getByText(orcaAccount.configDir)).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Add as account" }));

    await vi.waitFor(() => expect(setup.persist).toHaveBeenCalledTimes(1));
    expect(setup.persist).toHaveBeenCalledWith({
      operation: "create",
      instanceId: expect.any(String),
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        displayName: "orca@example.com",
        config: { homePath: orcaAccount.configDir, homeMode: "direct" },
      },
    });
    expect(onAccountAdded).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("mounts a default ~/.claude account with explicit homeMode: 'direct' and no homePath", async () => {
    resetSetupMocks();
    setup.scan.mockResolvedValue({
      _tag: "Success",
      value: { accounts: [{ ...defaultAccount, matchedInstanceIds: [] }] },
    });
    const onAccountAdded = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ClaudeScannedAccountsDialog
          open={true}
          environmentId={environmentId}
          environmentLabel="This device"
          targetInstanceId={targetInstanceId}
          canAdopt={true}
          onOpenChange={onOpenChange}
          onAccountAdded={onAccountAdded}
        />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("primary@example.com")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Add as account" }));

    await vi.waitFor(() => expect(setup.persist).toHaveBeenCalledTimes(1));
    expect(setup.persist).toHaveBeenCalledWith({
      operation: "create",
      instanceId: expect.any(String),
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        displayName: "primary@example.com",
        config: { homeMode: "direct" },
      },
    });
    expect(onAccountAdded).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows confirmation warning before switching credentials and calls adoptClaudeCredential", async () => {
    resetSetupMocks();
    const onAccountAdopted = vi.fn();
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ClaudeScannedAccountsDialog
          open={true}
          environmentId={environmentId}
          environmentLabel="This device"
          targetInstanceId={targetInstanceId}
          canAdopt={true}
          onOpenChange={onOpenChange}
          onAccountAdopted={onAccountAdopted}
        />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("orca@example.com")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Switch this account" }));

    await expect
      .element(page.getByText(/backs up existing credentials, preserves MCP OAuth/i))
      .toBeVisible();
    expect(setup.adopt).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole("button", { name: "Confirm switch" }));

    await vi.waitFor(() => expect(setup.adopt).toHaveBeenCalledTimes(1));
    expect(setup.adopt).toHaveBeenCalledWith({
      environmentId,
      input: {
        targetInstanceId,
        sourceConfigDir: orcaAccount.configDir,
      },
    });
    expect(onAccountAdopted).toHaveBeenCalledWith({
      instanceId: targetInstanceId,
      email: "orca@example.com",
      backedUp: true,
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("rescans with an explicit custom directory when Scan folder is submitted", async () => {
    resetSetupMocks();
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <ClaudeScannedAccountsDialog
          open={true}
          environmentId={environmentId}
          environmentLabel="This device"
          onOpenChange={vi.fn()}
        />
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByText("orca@example.com")).toBeVisible();

    const input = page.getByLabelText("Additional Claude config folder path");
    await userEvent.fill(input, "~/.claude-work");
    await userEvent.click(page.getByRole("button", { name: "Scan folder" }));

    await vi.waitFor(() => expect(setup.scan).toHaveBeenCalledTimes(2));
    expect(setup.scan).toHaveBeenNthCalledWith(2, {
      environmentId,
      input: { extraConfigDir: "~/.claude-work" },
    });
  });
});
