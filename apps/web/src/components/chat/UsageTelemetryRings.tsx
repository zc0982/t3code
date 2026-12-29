import { useAtomValue } from "@effect/atom-react";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  deriveThreadContextWindow,
  deriveThreadTelemetryStats,
  formatCompactTokens,
  formatOutputSpeedText,
  formatPercentCompact,
  pairedItemWindows,
  parseProjectionTimestamp,
  resolveComposerQuotaSummary,
  resolveContextStrokeColor,
  resolveContextTone,
  resolveQuotaStrokeColor,
  resolveQuotaTone,
  usageWindowLeftPercent,
  usageWindowResetsAt,
  windowShortTag,
  type PairedUsageItem,
  type UsageWindowGroup,
  type UsageWindowLike,
} from "@t3tools/client-runtime/state/usage-telemetry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ArrowRightIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { useQuietThreadProjection } from "../../state/entities";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { useLiveOutputSpeed } from "./useLiveOutputSpeed";

const EMPTY_USAGE_SOURCES: UsageLimitSourceSnapshots = [];
const RING_ACCENT_COLOR = "var(--app-theme-accent, currentColor)";

function openUsageLimitsPage() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

function resolveTagText(
  window: UsageWindowLike,
  resolve: ReturnType<typeof useMessages>,
): string | null {
  const tag = windowShortTag(window);
  if (!tag) return null;
  return tag.kind === "literal" ? tag.text : resolve(tag.message);
}

function resolvePoolTitle(
  item: PairedUsageItem<UsageWindowLike>,
  fallbackQuotaLabel: string,
): string {
  return item.baseTitle || fallbackQuotaLabel;
}

export function UsageRingSvg({
  size = 36,
  outerPct = null,
  innerPct = null,
  outerColor = "#D4714E",
  innerColor = "#2F855A",
  stroke = 3.2,
  gap,
  trackOpacity = 0.16,
  className,
}: {
  readonly size?: number;
  readonly outerPct?: number | null;
  readonly innerPct?: number | null;
  readonly outerColor?: string;
  readonly innerColor?: string;
  readonly stroke?: number;
  readonly gap?: number;
  readonly trackOpacity?: number;
  readonly className?: string;
}) {
  const center = size / 2;
  const dual = outerPct !== null && innerPct !== null;
  const pad = size <= 20 ? 0.3 : 0.5;
  const ringGap = gap ?? (size <= 20 ? 1.4 : 2.0);
  const rOut = center - stroke / 2 - pad;
  const rIn = dual ? Math.max(2.6, rOut - stroke - ringGap) : rOut;

  const renderCircle = (radius: number, pct: number, color: string, key: string) => {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const circumference = 2 * Math.PI * radius;
    const dash = (clamped / 100) * circumference;
    const strokeStyle = color.startsWith("var(") ? { stroke: color } : undefined;
    return (
      <g key={key}>
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={color}
          style={strokeStyle}
          strokeOpacity={trackOpacity}
          strokeWidth={stroke}
        />
        {clamped > 0 ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke={color}
            style={strokeStyle}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${dash.toFixed(2)} ${circumference.toFixed(2)}`}
            transform={`rotate(-90 ${center} ${center})`}
          />
        ) : null}
      </g>
    );
  };

  return (
    <svg
      data-usage-ring="true"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn("block shrink-0 overflow-visible", className)}
      aria-hidden="true"
    >
      {outerPct !== null ? renderCircle(rOut, outerPct, outerColor, "outer") : null}
      {innerPct !== null ? renderCircle(dual ? rIn : rOut, innerPct, innerColor, "inner") : null}
    </svg>
  );
}

function UsageQuotaPopoverCard({
  groups,
  now,
  activeQuota,
  providerName,
  showUsed,
  onClose,
}: {
  readonly groups: readonly UsageWindowGroup<UsageWindowLike>[];
  readonly now: number;
  readonly activeQuota: PairedUsageItem<UsageWindowLike> | null;
  readonly providerName: string;
  readonly showUsed: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const quotaFallback = gt({ context: "fallback label for unnamed quota pool" })`Quota`;
  const activeWindows = activeQuota ? pairedItemWindows(activeQuota) : [];
  const allPaired = groups.flatMap((group) => group.paired);
  const modeSuffix = showUsed
    ? gt({ context: "consumed usage" })`Used`
    : gt({ context: "remaining usage" })`Left`;

  const subtitle = (() => {
    if (providerName) {
      return gt`${{ provider: providerName }} · ${{ mode: modeSuffix }}`;
    }
    const dualItems = allPaired.filter((item) => item.kind === "dual");
    if (dualItems.length > 0) {
      const pairLabels = new Set(
        dualItems
          .map((item) => {
            const st = resolveTagText(item.shortWindow, m);
            const lt = resolveTagText(item.longWindow, m);
            return st && lt ? `${st} / ${lt}` : "";
          })
          .filter(Boolean),
      );
      if (pairLabels.size === 1) {
        const [pairTag] = pairLabels;
        if (pairTag) return gt`${{ pair: pairTag }} · ${{ mode: modeSuffix }}`;
      }
    }
    return gt`Live quota · ${{ mode: modeSuffix }}`;
  })();

  const renderReset = (window: UsageWindowLike) => {
    const resetsAt = usageWindowResetsAt(window, now);
    const resetMs = parseProjectionTimestamp(resetsAt);
    const duration =
      Number.isFinite(resetMs) && resetMs > now ? formatDuration(resetMs - now, m) : null;
    return duration ? (
      <span className="shrink-0 whitespace-nowrap text-xs leading-4 text-muted-foreground tabular-nums">
        {gt`Resets in ${{ duration }}`}
      </span>
    ) : null;
  };

  return (
    <div className="box-border flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 p-2 text-xs leading-4.5 text-foreground">
      <div className="flex min-h-6 items-center justify-between gap-2 px-2">
        <span className="font-semibold text-foreground">{gt`Usage`}</span>
        <span className="truncate text-xs leading-4 text-muted-foreground">{subtitle}</span>
      </div>

      {allPaired.length > 0 ? (
        <div className="flex flex-col gap-1">
          {groups.map((group) => (
            <div key={group.key} className="flex flex-col gap-1">
              {group.accountLabel ? (
                <span className="px-2 pt-1 text-2xs font-medium text-muted-foreground">
                  {group.accountLabel}
                </span>
              ) : null}
              {group.paired.map((item) => {
                const isActive = pairedItemWindows(item).some((w) => activeWindows.includes(w));
                const title = resolvePoolTitle(item, quotaFallback);
                const activeBadge = isActive ? (
                  <span className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-2xs leading-none font-medium text-primary">
                    {gt({ context: "currently active quota pool badge" })`Active`}
                  </span>
                ) : null;

                if (item.kind === "dual") {
                  const shortLeft = usageWindowLeftPercent(item.shortWindow);
                  const longLeft = usageWindowLeftPercent(item.longWindow);
                  const shortDisplayed = usageLimitDisplayPercent(shortLeft, showUsed);
                  const longDisplayed = usageLimitDisplayPercent(longLeft, showUsed);
                  const shortColor = resolveQuotaStrokeColor(shortLeft, false);
                  const longColor = resolveQuotaStrokeColor(longLeft, true);
                  const shortTag = resolveTagText(item.shortWindow, m);
                  const longTag = resolveTagText(item.longWindow, m);

                  return (
                    <Link
                      key={item.key}
                      to="/usage"
                      onClick={() => {
                        openUsageLimitsPage();
                        onClose();
                      }}
                      className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-left no-underline transition-colors hover:bg-black/[0.06] focus-visible:outline-2 focus-visible:outline-ring dark:hover:bg-white/[0.09]"
                    >
                      <span className="inline-flex w-9 shrink-0 justify-center">
                        <UsageRingSvg
                          size={36}
                          outerPct={longDisplayed}
                          innerPct={shortDisplayed}
                          outerColor={longColor}
                          innerColor={shortColor}
                          stroke={3.2}
                          gap={2.0}
                        />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                            {title}
                          </span>
                          {activeBadge}
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="size-1.5 shrink-0 rounded-full"
                              style={{ backgroundColor: shortColor }}
                              aria-hidden="true"
                            />
                            {shortTag ? (
                              <span className="min-w-6 text-xs text-muted-foreground">
                                {shortTag}
                              </span>
                            ) : null}
                            <span
                              className="text-xs font-semibold tabular-nums"
                              style={shortLeft <= 20 ? { color: shortColor } : undefined}
                            >
                              {shortDisplayed}%
                            </span>
                          </span>
                          {renderReset(item.shortWindow)}
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="size-1.5 shrink-0 rounded-full"
                              style={{ backgroundColor: longColor }}
                              aria-hidden="true"
                            />
                            {longTag ? (
                              <span className="min-w-6 text-xs text-muted-foreground">
                                {longTag}
                              </span>
                            ) : null}
                            <span
                              className="text-xs font-semibold tabular-nums"
                              style={longLeft <= 20 ? { color: longColor } : undefined}
                            >
                              {longDisplayed}%
                            </span>
                          </span>
                          {renderReset(item.longWindow)}
                        </div>
                      </div>
                    </Link>
                  );
                }

                const left = usageWindowLeftPercent(item.window);
                const displayed = usageLimitDisplayPercent(left, showUsed);
                const color = resolveQuotaStrokeColor(left, false);

                return (
                  <Link
                    key={item.key}
                    to="/usage"
                    onClick={() => {
                      openUsageLimitsPage();
                      onClose();
                    }}
                    className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-left no-underline transition-colors hover:bg-black/[0.06] focus-visible:outline-2 focus-visible:outline-ring dark:hover:bg-white/[0.09]"
                  >
                    <span className="inline-flex w-9 shrink-0 justify-center">
                      <UsageRingSvg
                        size={32}
                        outerPct={displayed}
                        innerPct={null}
                        outerColor={color}
                        stroke={3.1}
                      />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                            {title}
                          </span>
                          {activeBadge}
                        </span>
                        <span
                          className="shrink-0 text-xs font-semibold tabular-nums"
                          style={left <= 20 ? { color } : undefined}
                        >
                          {displayed}%
                        </span>
                      </div>
                      {renderReset(item.window)}
                    </div>
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <div className="px-2 py-1 text-xs text-muted-foreground">{gt`Unavailable`}</div>
      )}

      <div className="border-t border-border pt-2">
        <Link
          to="/usage"
          onClick={() => {
            openUsageLimitsPage();
            onClose();
          }}
          className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground no-underline transition-colors hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.09]"
        >
          <span>{gt`View full usage`}</span>
          <ArrowRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}

function StatRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs leading-4">
      <span className="text-muted-foreground">{label}</span>
      <span className="shrink-0 font-medium text-foreground tabular-nums">{value}</span>
    </div>
  );
}

export function ContextStatsPopoverCard({
  usage,
  threadRef,
}: {
  readonly usage: ContextWindowSnapshot | null;
  readonly threadRef?: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const quietProjection = useQuietThreadProjection(threadRef ?? null)?.projection ?? null;
  const liveSpeed = useLiveOutputSpeed(threadRef ?? null);

  const stats = deriveThreadTelemetryStats({ projection: quietProjection, usage });
  const pct = stats.usedPercentage;
  const pctLabel = formatPercentCompact(pct);
  const barColor = pct !== null ? resolveContextStrokeColor(pct) : "currentColor";
  const isCritical = pct !== null && resolveContextTone(pct) === "error";

  const durationStr = (() => {
    const d = stats.duration;
    if (!d) return null;
    if (d.kind === "ms") return gt`${{ count: d.ms }} ms`;
    if (d.kind === "seconds") return gt`${{ seconds: d.text }}s`;
    return d.seconds > 0
      ? gt`${{ minutes: d.minutes }}m ${{ seconds: d.seconds }}s`
      : gt`${{ minutes: d.minutes }}m`;
  })();

  const hasIO = usage?.inputTokens != null || usage?.outputTokens != null;
  const hasLastIO = usage?.lastInputTokens != null || usage?.lastOutputTokens != null;
  const totalLabel =
    stats.totalTokens === null
      ? null
      : stats.totalTokens >= 1_000 && stats.totalTokens < 1_000_000
        ? `${(stats.totalTokens / 1_000).toLocaleString(locale, { maximumFractionDigits: 1 })}k`
        : formatCompactTokens(stats.totalTokens, locale);

  const liveRate = liveSpeed && Number.isFinite(liveSpeed.value) ? liveSpeed.value : null;
  const isLive = liveRate !== null;
  const displayRate = isLive ? liveRate : stats.lastTurnRate;
  const speedValue = formatOutputSpeedText(displayRate, locale, isLive);

  const missingHint = gt`Not reported by current provider`;
  const speedTitle =
    speedValue === null
      ? missingHint
      : isLive
        ? gt`Estimate: output tokens of this turn's finished calls ÷ model time (tools and waits excluded, first-token latency included)`
        : gt`Estimate: last turn output tokens (incl. reasoning and tool arguments) ÷ model time (tools and waits excluded, first-token latency included)`;

  const tokensTitle =
    stats.totalTokens !== null
      ? stats.totalTokensPartial
        ? gt`${{ tokens: stats.totalTokens.toLocaleString(locale) }} (summed from ${{ count: stats.ioTurns }}/${{ total: stats.completedTurns }} completed turns with details)`
        : stats.totalTokens.toLocaleString(locale)
      : missingHint;

  const cacheTitle =
    stats.avgCacheHit !== null
      ? stats.avgCachePartial
        ? gt`Averaged across ${{ count: stats.cacheTurns }}/${{ total: stats.completedTurns }} completed turns with cache details`
        : undefined
      : missingHint;

  const activityParts = [
    stats.turnCount !== null
      ? m(
          msg`${plural(
            { count: stats.turnCount },
            {
              one: part`${{ count: stats.turnCount }} turn`,
              other: part`${{ count: stats.turnCount }} turns`,
            },
          )}`,
        )
      : null,
    stats.toolCount !== null
      ? m(
          msg`${plural(
            { count: stats.toolCount },
            {
              one: part`${{ count: stats.toolCount }} step`,
              other: part`${{ count: stats.toolCount }} steps`,
            },
          )}`,
        )
      : null,
  ].filter((partValue): partValue is string => partValue !== null);

  const metrics = [
    {
      key: "activity",
      label: gt`Turns & steps`,
      value: activityParts.join(" · ") || null,
      unit: null,
      title: undefined,
    },
    {
      key: "speed",
      label: isLive ? gt`Live output rate` : gt`Last turn output rate`,
      value: speedValue,
      unit: "tok/s",
      title: speedTitle,
    },
    {
      key: "tokens",
      label: gt`Total tokens`,
      value: totalLabel,
      unit: null,
      title: tokensTitle,
    },
    {
      key: "cache",
      label: gt`Avg cache hit`,
      value: stats.avgCacheHit,
      unit: null,
      title: cacheTitle,
    },
  ];

  const showSessionSection =
    stats.costText !== null ||
    stats.lastCacheHit !== null ||
    stats.messageCount !== null ||
    stats.autoCompactThreshold !== null;

  return (
    <div className="box-border flex max-h-[min(500px,var(--available-height,calc(100vh-2rem)))] w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto overscroll-contain p-2 text-xs leading-4.5 text-foreground">
      <h3 className="m-0 px-2 py-0.5 text-xs leading-4.5 font-semibold text-foreground">
        {gt`Context & stats`}
      </h3>

      {usage ? (
        <div
          data-low={isCritical ? "true" : undefined}
          className={cn(
            "grid gap-2 rounded-xl p-3",
            isCritical ? "bg-error/12" : "bg-primary/10 dark:bg-primary/14",
          )}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-2.5">
            <span className="text-xs leading-4 text-muted-foreground">{gt`Context used`}</span>
            <span
              className="text-2xl leading-7 font-semibold tracking-tight tabular-nums"
              style={pct !== null && pct >= 75 ? { color: barColor } : undefined}
            >
              {pctLabel ?? formatCompactTokens(usage.usedTokens, locale)}
            </span>
          </div>
          {pct !== null ? (
            <div
              className="relative h-[5px] overflow-hidden rounded-full bg-muted-foreground/22"
              role="meter"
              aria-label={gt`Context used`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pct)}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${pct}%`,
                  backgroundColor: barColor === "currentColor" ? RING_ACCENT_COLOR : barColor,
                }}
              />
              {stats.thresholdPercent !== null ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-0 w-px bg-foreground/60"
                  style={{ left: `${stats.thresholdPercent}%` }}
                />
              ) : null}
            </div>
          ) : null}
          {stats.maxTokens !== null ? (
            <span className="text-xs leading-4 text-muted-foreground tabular-nums">
              {gt`${{ used: formatCompactTokens(usage.usedTokens, locale) }} / ${{ max: formatCompactTokens(stats.maxTokens, locale) }} tokens`}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-1.5">
        {metrics.map((metric) => {
          const cardClassName =
            "grid min-w-0 gap-0.5 rounded-lg bg-muted/45 p-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:bg-muted/35";
          const content = (
            <>
              <span className="text-xs leading-4 text-muted-foreground">{metric.label}</span>
              <div
                className={cn(
                  "wrap-anywhere text-sm leading-5 font-semibold tabular-nums",
                  metric.value === null && "text-muted-foreground",
                )}
              >
                {metric.value ?? "-"}
                {metric.value !== null && metric.unit ? (
                  <span className="ms-1 text-xs font-medium text-muted-foreground">
                    {metric.unit}
                  </span>
                ) : null}
              </div>
            </>
          );
          if (!metric.title) {
            return (
              <div
                key={metric.key}
                data-metric={metric.key}
                data-missing={metric.value === null ? "true" : undefined}
                className={cardClassName}
              >
                {content}
              </div>
            );
          }
          return (
            <Tooltip key={metric.key}>
              <TooltipTrigger
                render={
                  <div
                    tabIndex={0}
                    data-metric={metric.key}
                    data-missing={metric.value === null ? "true" : undefined}
                    className={cardClassName}
                  />
                }
              >
                {content}
              </TooltipTrigger>
              <TooltipPopup side="top" sideOffset={8}>
                <span className="max-w-56 text-foreground">{metric.title}</span>
              </TooltipPopup>
            </Tooltip>
          );
        })}
      </div>

      {showSessionSection ? (
        <div className="grid gap-1 border-t border-border px-2 pt-2">
          <span className="text-xs font-semibold text-muted-foreground">{gt`Session`}</span>
          {stats.costText ? <StatRow label={gt`Estimated cost`} value={stats.costText} /> : null}
          {stats.lastCacheHit ? (
            <StatRow label={gt`Last cache hit`} value={stats.lastCacheHit} />
          ) : null}
          {stats.messageCount !== null ? (
            <StatRow label={gt`Messages`} value={stats.messageCount.toLocaleString(locale)} />
          ) : null}
          {stats.autoCompactThreshold !== null ? (
            <StatRow
              label={gt`Auto-compact`}
              value={
                stats.tokensToCompact !== null && stats.tokensToCompact > 0
                  ? gt`${{ threshold: formatCompactTokens(stats.autoCompactThreshold, locale) }} (${{ left: formatCompactTokens(stats.tokensToCompact, locale) }} left)`
                  : gt`${{ threshold: formatCompactTokens(stats.autoCompactThreshold, locale) }} (reached)`
              }
            />
          ) : null}
        </div>
      ) : null}

      {durationStr || hasLastIO ? (
        <div className="grid gap-1 border-t border-border px-2 pt-2">
          <span className="text-xs font-semibold text-muted-foreground">{gt`Last turn`}</span>
          {durationStr ? <StatRow label={gt`Turn duration`} value={durationStr} /> : null}
          {hasLastIO && usage ? (
            <StatRow
              label={gt`Input / output`}
              value={`${formatCompactTokens(usage.lastInputTokens ?? 0, locale)} / ${formatCompactTokens(usage.lastOutputTokens ?? 0, locale)}`}
            />
          ) : null}
        </div>
      ) : null}

      {usage ? (
        <div className="grid gap-1 border-t border-border px-2 pt-2">
          <span className="text-xs font-semibold text-muted-foreground">{gt`Token details`}</span>
          {hasIO ? (
            <StatRow
              label={gt`Input / output`}
              value={`${formatCompactTokens(usage.inputTokens ?? 0, locale)} / ${formatCompactTokens(usage.outputTokens ?? 0, locale)}`}
            />
          ) : (
            <StatRow label={gt`Used`} value={usage.usedTokens.toLocaleString(locale)} />
          )}
          {usage.cachedInputTokens != null && usage.cachedInputTokens > 0 ? (
            <StatRow
              label={gt`Cached input`}
              value={formatCompactTokens(usage.cachedInputTokens, locale)}
            />
          ) : null}
          {usage.reasoningOutputTokens != null && usage.reasoningOutputTokens > 0 ? (
            <StatRow
              label={gt`Reasoning output`}
              value={formatCompactTokens(usage.reasoningOutputTokens, locale)}
            />
          ) : null}
          {stats.maxTokens !== null && stats.remainingTokens !== null ? (
            <StatRow
              label={gt`Limit / remaining`}
              value={`${formatCompactTokens(stats.maxTokens, locale)} / ${formatCompactTokens(stats.remainingTokens, locale)}`}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ComposerQuotaRing({
  environmentId,
  providerInstanceId,
  activeModel,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly activeModel: string | null;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const nowMinute = useNowMinute();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const rawProviders =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const providers = resolveProvidersForCwd(rawProviders, cwd);
  const sources = serverConfig?.usageLimitSources ?? EMPTY_USAGE_SOURCES;
  const now = Date.parse(`${nowMinute}:00Z`);

  const summary = resolveComposerQuotaSummary({
    providerInstanceId,
    activeModel,
    providers,
    sources,
    now,
  });
  const totalPaired = summary.groups.reduce((sum, group) => sum + group.paired.length, 0);
  if (totalPaired === 0) return null;

  const { primary, activeQuota, providerName, groups } = summary;
  const isDual = primary?.kind === "dual";
  const shortLeft = primary ? usageWindowLeftPercent(pairedItemWindows(primary)[0]!) : null;
  const longLeft = primary?.kind === "dual" ? usageWindowLeftPercent(primary.longWindow) : null;
  const shortDisplayed = shortLeft !== null ? usageLimitDisplayPercent(shortLeft, showUsed) : null;
  const longDisplayed = longLeft !== null ? usageLimitDisplayPercent(longLeft, showUsed) : null;
  const shortColor =
    shortLeft === null ? "currentColor" : resolveQuotaStrokeColor(shortLeft, false);
  const longColor = longLeft !== null ? resolveQuotaStrokeColor(longLeft, true) : shortColor;
  const worstLeft =
    shortLeft !== null && longLeft !== null ? Math.min(shortLeft, longLeft) : shortLeft;
  const textColor =
    worstLeft !== null && resolveQuotaTone(worstLeft) !== "normal"
      ? resolveQuotaStrokeColor(worstLeft, false)
      : undefined;
  const quotaFallback = gt({ context: "fallback label for unnamed quota pool" })`Quota`;
  const primaryTitle = primary ? resolvePoolTitle(primary, quotaFallback) : "";
  const ariaLabel = !primary
    ? gt`View all quotas`
    : isDual && longDisplayed !== null && shortDisplayed !== null
      ? showUsed
        ? providerName
          ? gt`${{ provider: providerName }} · ${{ title: primaryTitle }} ${{ short: shortDisplayed }}% and ${{ long: longDisplayed }}% used, hover for quota details`
          : gt`${{ title: primaryTitle }} ${{ short: shortDisplayed }}% and ${{ long: longDisplayed }}% used, hover for quota details`
        : providerName
          ? gt`${{ provider: providerName }} · ${{ title: primaryTitle }} ${{ short: shortLeft ?? 0 }}% and ${{ long: longLeft ?? 0 }}% remaining, hover for quota details`
          : gt`${{ title: primaryTitle }} ${{ short: shortLeft ?? 0 }}% and ${{ long: longLeft ?? 0 }}% remaining, hover for quota details`
      : showUsed
        ? providerName
          ? gt`${{ provider: providerName }} · ${{ title: primaryTitle }} ${{ percent: shortDisplayed ?? 0 }}% used, hover for quota details`
          : gt`${{ title: primaryTitle }} ${{ percent: shortDisplayed ?? 0 }}% used, hover for quota details`
        : providerName
          ? gt`${{ provider: providerName }} · ${{ title: primaryTitle }} ${{ percent: shortLeft ?? 0 }}% remaining, hover for quota details`
          : gt`${{ title: primaryTitle }} ${{ percent: shortLeft ?? 0 }}% remaining, hover for quota details`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        delay={80}
        closeDelay={160}
        render={
          <button
            type="button"
            data-composer-quota-ring="true"
            onPointerDown={(event) => event.preventDefault()}
            aria-label={ariaLabel}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs leading-none font-medium text-foreground tabular-nums transition-colors hover:bg-black/[0.06] focus-visible:outline-2 focus-visible:outline-ring active:bg-black/[0.095] data-popup-open:bg-black/[0.06] dark:hover:bg-white/[0.095] dark:active:bg-white/[0.14] dark:data-popup-open:bg-white/[0.095]"
          />
        }
      >
        {isDual ? (
          <UsageRingSvg
            size={16}
            outerPct={longDisplayed}
            innerPct={shortDisplayed}
            outerColor={longColor}
            innerColor={shortColor}
            stroke={1.8}
            gap={1.4}
          />
        ) : (
          <UsageRingSvg
            size={16}
            outerPct={shortDisplayed ?? 0}
            innerPct={null}
            outerColor={shortColor}
            stroke={2.0}
          />
        )}
        <span className="leading-none" style={textColor ? { color: textColor } : undefined}>
          {shortDisplayed === null ? gt`Usage` : `${shortDisplayed}%`}
        </span>
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" sideOffset={10} padding="none" aria-label={gt`Usage`}>
        {open ? (
          <UsageQuotaPopoverCard
            groups={groups}
            now={now}
            activeQuota={activeQuota}
            providerName={providerName}
            showUsed={showUsed}
            onClose={() => setOpen(false)}
          />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

export function ComposerContextStatsPill({
  threadRef,
}: {
  readonly threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [open, setOpen] = useState(false);
  const quietProjection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const liveSpeed = useLiveOutputSpeed(threadRef);
  const contextWindow = deriveThreadContextWindow(quietProjection);
  const stats = deriveThreadTelemetryStats({ projection: quietProjection, usage: contextWindow });

  const liveRate = liveSpeed && Number.isFinite(liveSpeed.value) ? liveSpeed.value : null;
  const isLive = liveRate !== null;
  const liveIdle = liveSpeed ? liveSpeed.idle : false;
  const displayRate = isLive ? liveRate : stats.lastTurnRate;
  const speedText = formatOutputSpeedText(displayRate, locale, isLive);

  if (!contextWindow && speedText === null) return null;

  const rawPct = stats.usedPercentage;
  const pct = rawPct !== null ? Math.round(rawPct) : 0;
  const pctText = contextWindow ? formatPercentCompact(rawPct) : null;
  const usedText = contextWindow ? formatCompactTokens(contextWindow.usedTokens, locale) : null;
  const ctxSummary = contextWindow
    ? [pctText ?? usedText, stats.costText].filter(Boolean).join(" · ")
    : "";
  const speedLabel = speedText !== null ? `${speedText} tok/s` : "";
  const showLiveDot = isLive && !liveIdle;
  const col = rawPct !== null ? resolveContextStrokeColor(pct) : "currentColor";
  const ringCol = rawPct !== null && col === "currentColor" ? RING_ACCENT_COLOR : col;

  const ariaLabel =
    ctxSummary && speedLabel
      ? gt`Context ${{ summary: ctxSummary }}, ${{ speed: speedLabel }}, hover for details`
      : ctxSummary
        ? gt`Context ${{ summary: ctxSummary }}, hover for details`
        : speedLabel
          ? gt`${{ speed: speedLabel }}, hover for details`
          : gt`Context & stats`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        delay={80}
        closeDelay={160}
        render={
          <button
            type="button"
            data-composer-context-stats="true"
            onPointerDown={(event) => event.preventDefault()}
            aria-label={ariaLabel}
            className={cn(
              "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs leading-none font-medium text-muted-foreground tabular-nums transition-colors hover:bg-black/[0.06] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring active:bg-black/[0.095] data-popup-open:bg-black/[0.06] dark:hover:bg-white/[0.095] dark:active:bg-white/[0.14] dark:data-popup-open:bg-white/[0.095] @max-[426px]/composer:hidden",
              // Avoid rendering an empty button when only speed is present and speed text collapses.
              !contextWindow && "@max-[640px]/composer:hidden",
            )}
          />
        }
      >
        {ctxSummary ? (
          <span
            className="leading-none @max-[496px]/composer:hidden"
            style={rawPct !== null && pct >= 75 ? { color: col } : undefined}
          >
            {ctxSummary}
          </span>
        ) : null}
        {ctxSummary && speedLabel ? (
          <span aria-hidden="true" className="leading-none opacity-45 @max-[640px]/composer:hidden">
            ·
          </span>
        ) : null}
        {speedLabel ? (
          <span
            data-idle={!showLiveDot ? "true" : undefined}
            className={cn(
              "inline-flex items-center gap-1 leading-none tabular-nums @max-[640px]/composer:hidden",
              showLiveDot ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {showLiveDot ? (
              <span aria-hidden="true" className="size-[5px] shrink-0 rounded-full bg-primary" />
            ) : null}
            {speedLabel}
          </span>
        ) : null}
        {contextWindow ? (
          <UsageRingSvg
            size={16}
            outerPct={pct}
            innerPct={null}
            outerColor={ringCol}
            stroke={2.0}
            trackOpacity={0.22}
          />
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="end"
        sideOffset={10}
        padding="none"
        aria-label={gt`Context & stats`}
      >
        {open ? <ContextStatsPopoverCard usage={contextWindow} threadRef={threadRef} /> : null}
      </PopoverPopup>
    </Popover>
  );
}
