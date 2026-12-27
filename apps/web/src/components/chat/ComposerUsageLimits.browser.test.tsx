import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitsReport } from "@t3tools/contracts/providerUsageLimits";
import { useMessages } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { usageLimitsBannerItem } from "./ComposerUsageLimits";

const checkedAt = IsoDateTime.make("2026-10-25T16:00:00.000Z");

function BannerHarness({
  report,
  refreshing,
  onRefresh,
}: {
  readonly report: UsageLimitsReport;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
}) {
  const messages = useMessages();
  return (
    <ComposerBannerStack
      items={[
        usageLimitsBannerItem(
          "usage-limits:test",
          report,
          EnvironmentId.make("desk"),
          vi.fn(),
          messages,
          { refreshing, onRefresh },
        ),
      ]}
    />
  );
}

describe("usageLimitsBannerItem", () => {
  it("shows Checking… once without 0 accounts while empty report is refreshing", async () => {
    const onRefresh = vi.fn();
    const emptyReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [],
      notices: [],
    };
    await using screen = await render(
      <BannerHarness report={emptyReport} refreshing onRefresh={onRefresh} />,
    );

    await expect.element(screen.getByText("Usage limits")).toBeVisible();
    await expect.element(screen.getByText("Checking…")).toBeVisible();
    expect(screen.getByText("Checking…").elements()).toHaveLength(1);
    await expect.element(screen.getByText(/0 accounts/i)).not.toBeInTheDocument();

    const refreshButton = screen.getByRole("button", { name: "Refresh limits" });
    await expect.element(refreshButton).toBeDisabled();
    await expect.element(refreshButton).toHaveAttribute("aria-busy", "true");
  });

  it("shows No limits reported. when idle with no accounts and triggers manual refresh", async () => {
    const onRefresh = vi.fn();
    const emptyReport: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [],
      notices: [],
    };
    await using screen = await render(
      <BannerHarness report={emptyReport} refreshing={false} onRefresh={onRefresh} />,
    );

    await expect.element(screen.getByText("No limits reported.")).toBeVisible();

    const refreshButton = screen.getByRole("button", { name: "Refresh limits" });
    await expect.element(refreshButton).toBeEnabled();
    await expect.element(refreshButton).toHaveAttribute("aria-busy", "false");
    await refreshButton.click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("renders populated account summary and windows and invokes onRefresh", async () => {
    const onRefresh = vi.fn();
    const report: UsageLimitsReport = {
      createdAt: checkedAt,
      accounts: [
        {
          id: TrimmedNonEmptyString.make("antigravity:desk"),
          driver: ProviderDriverKind.make("antigravity"),
          label: TrimmedNonEmptyString.make("Google account"),
          instanceId: ProviderInstanceId.make("antigravity"),
          displayName: "Google account",
          limits: {
            checkedAt,
            windows: [
              {
                id: TrimmedNonEmptyString.make("gemini-5h"),
                label: TrimmedNonEmptyString.make("Gemini 5h"),
                kind: "session",
                usedPercent: 20,
                resetsAt: IsoDateTime.make("2026-10-25T20:00:00.000Z"),
              },
            ],
          },
        },
      ],
      notices: [],
    };
    await using screen = await render(
      <BannerHarness report={report} refreshing={false} onRefresh={onRefresh} />,
    );

    await expect.element(screen.getByText("Antigravity · Google account")).toBeVisible();
    await expect.element(screen.getByText("Gemini 5h")).toBeVisible();
    await expect.element(screen.getByText("80% left")).toBeVisible();

    await screen.getByRole("button", { name: "Refresh limits" }).click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
