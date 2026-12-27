import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const setup = vi.hoisted(() => ({
  auth: null as ProviderAuthState | null,
  respondAuth: vi.fn(),
  startAuth: vi.fn(),
  completeAuth: vi.fn(),
  cancelAuth: vi.fn(),
  logoutAuth: vi.fn(),
  openExternal: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: (() => "auth") as never,
      startProviderAuth: setup.startAuth as never,
      respondProviderAuth: setup.respondAuth as never,
      completeProviderAuth: setup.completeAuth as never,
      cancelProviderAuth: setup.cancelAuth as never,
      logoutProviderAuth: setup.logoutAuth as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: setup.auth,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));

vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () =>
    ({
      dialogs: { confirm: setup.confirm },
      shell: { openExternal: setup.openExternal },
    }) as never,
}));

vi.mock(import("./ProviderAuthTerminal"), () => ({
  default: () => <div data-testid="fake-auth-terminal">terminal</div>,
}));

import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";

const environmentId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("claude_work");

const claudeProvider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  installed: true,
  enabled: true,
  version: "2.1.336",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-12-04T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: false },
};

function resetMocks(auth: ProviderAuthState) {
  vi.clearAllMocks();
  setup.auth = auth;
  for (const command of [
    setup.respondAuth,
    setup.startAuth,
    setup.completeAuth,
    setup.cancelAuth,
    setup.logoutAuth,
  ]) {
    command.mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.openExternal.mockResolvedValue(undefined);
  setup.confirm.mockResolvedValue(false);
}

describe("ProviderAuthenticationSection", () => {
  it("shows a visible copyable sign-in link during Claude terminal login and copies the full URL", async () => {
    const authUrl = "https://claude.ai/oauth/authorize?client_id=test&state=xyz";
    resetMocks({
      instanceId,
      phase: "waiting",
      flowId: "flow-claude-1",
      authorizationUrl: authUrl,
      expiresAt: "2026-12-04T00:05:00.000Z",
      message: "Complete sign-in to continue.",
      interaction: {
        type: "terminal",
        id: "terminal",
        output: "Opening browser to sign in...",
        outputOffset: 30,
      },
    });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    using _clipboard = { [Symbol.dispose]: () => writeText.mockRestore() };

    await using _screen = await render(
      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel="This device"
        instanceId={instanceId}
        provider={claudeProvider}
        readOnly={false}
      />,
    );

    const urlInput = page.getByLabelText("Sign-in link");
    await expect.element(urlInput).toBeVisible();
    await expect.element(urlInput).toHaveAttribute("readonly", "");
    await expect.element(urlInput).toHaveValue(authUrl);
    await expect.element(page.getByTestId("fake-auth-terminal")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Copy sign-in link" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(authUrl));
    await expect.element(page.getByRole("button", { name: "Sign-in link copied" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Open browser" }));
    await vi.waitFor(() => expect(setup.openExternal).toHaveBeenCalledWith(authUrl));
  });

  it("shows the copyable sign-in link for browser flows with acceptsCallback false and records consent on copy", async () => {
    const authUrl = "https://example.com/oauth/authorize?state=browser-1";
    resetMocks({
      instanceId,
      phase: "waiting",
      flowId: "flow-browser-1",
      authorizationUrl: authUrl,
      expiresAt: "2026-12-04T00:05:00.000Z",
      message: "Complete sign-in to continue.",
      interaction: {
        type: "browser",
        id: "browser-1",
        url: authUrl,
        requiresConsent: true,
        acceptsCallback: false,
      },
    });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    using _clipboard = { [Symbol.dispose]: () => writeText.mockRestore() };

    await using _screen = await render(
      <ProviderAuthenticationSection
        environmentId={environmentId}
        environmentLabel="This device"
        instanceId={instanceId}
        provider={claudeProvider}
        readOnly={false}
      />,
    );

    await expect.element(page.getByLabelText("Sign-in link")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Copy sign-in link" }));

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(authUrl));
    await vi.waitFor(() =>
      expect(setup.respondAuth).toHaveBeenCalledWith({
        environmentId,
        input: {
          instanceId,
          flowId: "flow-browser-1",
          interactionId: "browser-1",
          response: { type: "browser", action: "accept" },
        },
      }),
    );
    await expect.element(page.getByLabelText("Sign-in link")).toHaveValue(authUrl);
  });
});
