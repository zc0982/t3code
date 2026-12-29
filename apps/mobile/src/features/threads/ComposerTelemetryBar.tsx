import { useAtomValue } from "@effect/atom-react";
import {
  deriveThreadContextWindow,
  deriveThreadTelemetryStats,
  formatCompactTokens,
  formatOutputSpeedText,
  formatPercentCompact,
  pairedItemWindows,
  resolveComposerQuotaSummary,
  resolveContextStrokeColor,
  resolveContextTone,
  resolveQuotaStrokeColor,
  resolveQuotaTone,
  usageWindowLeftPercent,
  windowShortTag,
  type UsageWindowLike,
} from "@t3tools/client-runtime/state/usage-telemetry";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { usageLimitsShowUsedAtom } from "../../state/preferences";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useLiveOutputSpeed } from "./useLiveOutputSpeed";

function resolveTagText(window: UsageWindowLike, m: ReturnType<typeof useMessages>): string | null {
  const tag = windowShortTag(window);
  if (!tag) return null;
  return tag.kind === "literal" ? tag.text : m(tag.message);
}

function ConcentricRingGlyph({
  outerColor,
  innerColor,
}: {
  readonly outerColor: string;
  readonly innerColor: string | null;
}) {
  return (
    <View
      className="items-center justify-center rounded-full"
      style={{
        width: 14,
        height: 14,
        borderWidth: 1.75,
        borderColor: outerColor,
      }}
    >
      {innerColor ? (
        <View
          className="rounded-full"
          style={{
            width: 7,
            height: 7,
            borderWidth: 1.75,
            borderColor: innerColor,
          }}
        />
      ) : null}
    </View>
  );
}

function StatRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text className="text-xs text-foreground-muted">{label}</Text>
      <Text className="text-xs font-t3-medium text-foreground">{value}</Text>
    </View>
  );
}

export function ComposerTelemetryBar({
  threadRef,
  providerInstanceId,
  activeModel,
  providers,
  sources,
  statsOpen,
  usageLimitsOpen,
  maxHeight,
  onToggleStats,
  onOpenUsageLimits,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly activeModel: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly statsOpen: boolean;
  readonly usageLimitsOpen: boolean;
  readonly maxHeight: number;
  readonly onToggleStats: () => void;
  readonly onOpenUsageLimits: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const showUsed = useAtomValue(usageLimitsShowUsedAtom) === true;
  const nowMs = useNowMinuteMs();

  const quietProjection = useQuietThreadStructure(threadRef)?.projection ?? null;
  const liveSpeed = useLiveOutputSpeed(threadRef);
  const contextWindow = deriveThreadContextWindow(quietProjection);
  const stats = deriveThreadTelemetryStats({ projection: quietProjection, usage: contextWindow });

  const quotaSummary = resolveComposerQuotaSummary({
    providerInstanceId,
    activeModel,
    providers,
    sources,
    now: nowMs,
  });
  const totalPaired = quotaSummary.groups.reduce((sum, group) => sum + group.paired.length, 0);
  const primary = quotaSummary.primary;

  const liveRate = liveSpeed && Number.isFinite(liveSpeed.value) ? liveSpeed.value : null;
  const isLive = liveRate !== null;
  const liveIdle = liveSpeed ? liveSpeed.idle : false;
  const displayRate = isLive ? liveRate : stats.lastTurnRate;
  const speedText = formatOutputSpeedText(displayRate, locale, isLive);

  const hasQuota = totalPaired > 0;
  const hasStats = contextWindow !== null || speedText !== null;
  if (!hasQuota && !hasStats) return null;

  const isDual = primary?.kind === "dual";
  const shortWindow = primary ? pairedItemWindows(primary)[0] : undefined;
  const longWindow = primary?.kind === "dual" ? primary.longWindow : undefined;
  const shortLeft = shortWindow ? usageWindowLeftPercent(shortWindow) : null;
  const longLeft = longWindow ? usageWindowLeftPercent(longWindow) : null;
  const shortDisplayed = shortLeft !== null ? usageLimitDisplayPercent(shortLeft, showUsed) : null;
  const longDisplayed = longLeft !== null ? usageLimitDisplayPercent(longLeft, showUsed) : null;
  const shortColor = shortLeft !== null ? resolveQuotaStrokeColor(shortLeft, false) : "#2F855A";
  const longColor = longLeft !== null ? resolveQuotaStrokeColor(longLeft, true) : "#D4714E";
  const shortTag = shortWindow ? resolveTagText(shortWindow, m) : null;
  const longTag = longWindow ? resolveTagText(longWindow, m) : null;

  const rawPct = stats.usedPercentage;
  const pct = rawPct !== null ? Math.round(rawPct) : null;
  const pctText = contextWindow ? formatPercentCompact(rawPct) : null;
  const usedText = contextWindow ? formatCompactTokens(contextWindow.usedTokens, locale) : null;
  const ctxSummary = contextWindow
    ? [pctText ?? usedText, stats.costText].filter(Boolean).join(" · ")
    : "";
  const showLiveDot = isLive && !liveIdle;
  const ctxColor =
    pct !== null && resolveContextTone(pct) !== "normal"
      ? resolveContextStrokeColor(pct)
      : undefined;

  const durationStr = (() => {
    const d = stats.duration;
    if (!d) return null;
    if (d.kind === "ms") return gt`${{ count: d.ms }} ms`;
    if (d.kind === "seconds") return gt`${{ seconds: d.text }}s`;
    return d.seconds > 0
      ? gt`${{ minutes: d.minutes }}m ${{ seconds: d.seconds }}s`
      : gt`${{ minutes: d.minutes }}m`;
  })();
  const totalLabel =
    stats.totalTokens !== null ? formatCompactTokens(stats.totalTokens, locale) : null;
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

  const quotaA11y =
    isDual && shortDisplayed !== null && longDisplayed !== null
      ? showUsed
        ? gt`Usage limits: ${{ short: shortDisplayed }}% and ${{ long: longDisplayed }}% used`
        : gt`Usage limits: ${{ short: shortDisplayed }}% and ${{ long: longDisplayed }}% left`
      : shortDisplayed !== null
        ? showUsed
          ? gt`Usage limits: ${{ percent: shortDisplayed }}% used`
          : gt`Usage limits: ${{ percent: shortDisplayed }}% left`
        : gt`Usage limits`;
  const statsA11y = [
    gt`Context & stats`,
    ctxSummary || null,
    speedText ? `${speedText} tok/s` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <View className="gap-1.5 px-4 pb-1">
      {statsOpen && hasStats ? (
        <View className="overflow-hidden rounded-[20px] border-continuous bg-card">
          <ScrollView
            bounces={false}
            showsVerticalScrollIndicator={false}
            style={{ maxHeight: Math.max(180, maxHeight) }}
          >
            <View className="gap-3 p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm font-t3-semibold text-foreground">
                  {gt`Context & stats`}
                </Text>
                <Pressable
                  accessibilityLabel={gt`Dismiss context stats`}
                  accessibilityRole="button"
                  hitSlop={12}
                  onPress={onToggleStats}
                  className="-me-1 p-1 active:opacity-60"
                >
                  <SymbolView
                    name="xmark"
                    size={14}
                    tintColorClassName="accent-icon-muted"
                    type="monochrome"
                  />
                </Pressable>
              </View>

              {contextWindow ? (
                <View className="gap-1.5 rounded-xl bg-subtle p-3">
                  <View className="flex-row items-baseline justify-between">
                    <Text className="text-xs text-foreground-muted">{gt`Context used`}</Text>
                    <Text
                      className="text-lg font-t3-semibold text-foreground"
                      style={ctxColor ? { color: ctxColor } : undefined}
                    >
                      {pctText ?? usedText}
                    </Text>
                  </View>
                  {rawPct !== null ? (
                    <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle-strong">
                      <View
                        style={{
                          flex: rawPct,
                          backgroundColor: ctxColor ?? "#3a83f7",
                          borderRadius: 999,
                        }}
                      />
                      <View style={{ flex: Math.max(0, 100 - rawPct) }} />
                    </View>
                  ) : null}
                  {stats.maxTokens !== null ? (
                    <Text className="text-xs text-foreground-muted">
                      {gt`${{ used: usedText ?? "0" }} / ${{ max: formatCompactTokens(stats.maxTokens, locale) }} tokens`}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              <View className="flex-row flex-wrap gap-2">
                <View className="min-w-[45%] flex-1 gap-0.5 rounded-xl bg-subtle p-2.5">
                  <Text className="text-2xs text-foreground-muted">{gt`Turns & steps`}</Text>
                  <Text className="text-sm font-t3-semibold text-foreground">
                    {activityParts.join(" · ") || "-"}
                  </Text>
                </View>
                <View className="min-w-[45%] flex-1 gap-0.5 rounded-xl bg-subtle p-2.5">
                  <Text className="text-2xs text-foreground-muted">
                    {isLive ? gt`Live output rate` : gt`Last turn output rate`}
                  </Text>
                  <Text className="text-sm font-t3-semibold text-foreground">
                    {speedText ? `${speedText} tok/s` : "-"}
                  </Text>
                </View>
                <View className="min-w-[45%] flex-1 gap-0.5 rounded-xl bg-subtle p-2.5">
                  <Text className="text-2xs text-foreground-muted">{gt`Total tokens`}</Text>
                  <Text className="text-sm font-t3-semibold text-foreground">
                    {totalLabel ?? "-"}
                  </Text>
                </View>
                <View className="min-w-[45%] flex-1 gap-0.5 rounded-xl bg-subtle p-2.5">
                  <Text className="text-2xs text-foreground-muted">{gt`Avg cache hit`}</Text>
                  <Text className="text-sm font-t3-semibold text-foreground">
                    {stats.avgCacheHit ?? "-"}
                  </Text>
                </View>
              </View>

              {stats.costText ||
              stats.lastCacheHit ||
              stats.messageCount !== null ||
              stats.autoCompactThreshold !== null ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  {stats.costText ? (
                    <StatRow label={gt`Estimated cost`} value={stats.costText} />
                  ) : null}
                  {stats.lastCacheHit ? (
                    <StatRow label={gt`Last cache hit`} value={stats.lastCacheHit} />
                  ) : null}
                  {stats.messageCount !== null ? (
                    <StatRow
                      label={gt`Messages`}
                      value={stats.messageCount.toLocaleString(locale)}
                    />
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
                </View>
              ) : null}

              {durationStr || contextWindow ? (
                <View className="gap-1 border-t border-border-subtle pt-2">
                  {durationStr ? <StatRow label={gt`Turn duration`} value={durationStr} /> : null}
                  {contextWindow &&
                  (contextWindow.inputTokens != null || contextWindow.outputTokens != null) ? (
                    <StatRow
                      label={gt`Input / output`}
                      value={`${formatCompactTokens(contextWindow.inputTokens ?? 0, locale)} / ${formatCompactTokens(contextWindow.outputTokens ?? 0, locale)}`}
                    />
                  ) : null}
                  {contextWindow?.cachedInputTokens != null &&
                  contextWindow.cachedInputTokens > 0 ? (
                    <StatRow
                      label={gt`Cached input`}
                      value={formatCompactTokens(contextWindow.cachedInputTokens, locale)}
                    />
                  ) : null}
                  {stats.maxTokens !== null && stats.remainingTokens !== null ? (
                    <StatRow
                      label={gt`Limit / remaining`}
                      value={`${formatCompactTokens(stats.maxTokens, locale)} / ${formatCompactTokens(stats.remainingTokens, locale)}`}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          </ScrollView>
        </View>
      ) : null}

      <View className="flex-row items-center justify-between gap-2">
        {hasQuota ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={quotaA11y}
            accessibilityState={{ expanded: usageLimitsOpen }}
            hitSlop={6}
            onPress={onOpenUsageLimits}
            className="min-h-8 min-w-0 shrink flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1 active:opacity-60"
          >
            <ConcentricRingGlyph
              outerColor={isDual ? longColor : shortColor}
              innerColor={isDual ? shortColor : null}
            />
            {isDual && shortDisplayed !== null && longDisplayed !== null ? (
              <Text numberOfLines={1} className="shrink text-2xs font-t3-medium text-foreground">
                <Text
                  className="text-2xs font-t3-medium text-foreground"
                  style={
                    shortLeft !== null && resolveQuotaTone(shortLeft) !== "normal"
                      ? { color: shortColor }
                      : undefined
                  }
                >
                  {shortTag ? `${shortTag} ${shortDisplayed}%` : `${shortDisplayed}%`}
                </Text>
                {" · "}
                <Text
                  className="text-2xs font-t3-medium text-foreground-muted"
                  style={
                    longLeft !== null && resolveQuotaTone(longLeft) !== "normal"
                      ? { color: longColor }
                      : undefined
                  }
                >
                  {longTag ? `${longTag} ${longDisplayed}%` : `${longDisplayed}%`}
                </Text>
              </Text>
            ) : (
              <Text
                numberOfLines={1}
                className="shrink text-2xs font-t3-medium text-foreground"
                style={
                  shortLeft !== null && resolveQuotaTone(shortLeft) !== "normal"
                    ? { color: shortColor }
                    : undefined
                }
              >
                {shortDisplayed !== null ? `${shortDisplayed}%` : gt`Usage`}
              </Text>
            )}
          </Pressable>
        ) : (
          <View />
        )}

        {hasStats ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={statsA11y}
            accessibilityState={{ expanded: statsOpen }}
            hitSlop={6}
            onPress={onToggleStats}
            className="min-h-8 min-w-0 shrink flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1 active:opacity-60"
          >
            {ctxSummary ? (
              <Text
                numberOfLines={1}
                className="shrink text-2xs font-t3-medium text-foreground-muted"
                style={ctxColor ? { color: ctxColor } : undefined}
              >
                {ctxSummary}
              </Text>
            ) : null}
            {ctxSummary && speedText ? (
              <Text className="text-2xs text-foreground-muted">·</Text>
            ) : null}
            {speedText ? (
              <View className="flex-row items-center gap-1">
                {showLiveDot ? <View className="size-1.5 rounded-full bg-primary" /> : null}
                <Text
                  numberOfLines={1}
                  className={
                    showLiveDot
                      ? "text-2xs font-t3-medium text-foreground"
                      : "text-2xs font-t3-medium text-foreground-muted"
                  }
                >
                  {`${speedText} tok/s`}
                </Text>
              </View>
            ) : null}
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
