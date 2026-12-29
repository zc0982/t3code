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
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { msg, part, plural } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { useLiveOutputSpeed } from "./useLiveOutputSpeed.ts";

function resolveTagText(window: UsageWindowLike, m: ReturnType<typeof useMessages>): string | null {
  const tag = windowShortTag(window);
  if (!tag) return null;
  return tag.kind === "literal" ? tag.text : m(tag.message);
}

function ConcentricRingGlyph(props: {
  readonly outerColor: string;
  readonly innerColor: string | null;
}) {
  return (
    <View
      layout={{
        width: 14,
        height: 14,
        borderWidth: 1.75,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ borderColor: props.outerColor, cornerRadius: 7 }}
    >
      {props.innerColor ? (
        <View
          layout={{ width: 7, height: 7, borderWidth: 1.75 }}
          style={{ borderColor: props.innerColor, cornerRadius: 3.5 }}
        />
      ) : null}
    </View>
  );
}

function StatRow({ label, value }: { readonly label: string; readonly value: string }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
      <Text fontSize={12} color={theme.secondary}>
        {label}
      </Text>
      <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
        {value}
      </Text>
    </View>
  );
}

export function ComposerTelemetryBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly hasThread: boolean;
  readonly statsOpen: boolean;
  readonly onToggleStats: () => void;
  readonly onOpenUsageLimits: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const nowMs = useNowMinuteMs();

  const picks = useThreadPicks(props.threadRef);
  const quietProjection =
    useAtomValue(environmentThreadDetails.quietThreadAtom(props.threadRef))?.projection ?? null;
  const liveSpeed = useLiveOutputSpeed(props.hasThread ? props.threadRef : null);
  const contextWindow = props.hasThread ? deriveThreadContextWindow(quietProjection) : null;
  const stats = deriveThreadTelemetryStats({
    projection: props.hasThread ? quietProjection : null,
    usage: contextWindow,
  });

  const selection = picks.selection;
  const config = picks.config;
  const quotaSummary = resolveComposerQuotaSummary({
    providerInstanceId: selection?.instanceId ?? null,
    activeModel: selection?.model ?? null,
    providers: config?.providers ?? [],
    sources: config?.usageLimitSources ?? [],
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
    if (d.kind === "ms") return m(msg`${{ count: d.ms }} ms`);
    if (d.kind === "seconds") return m(msg`${{ seconds: d.text }}s`);
    return d.seconds > 0
      ? m(msg`${{ minutes: d.minutes }}m ${{ seconds: d.seconds }}s`)
      : m(msg`${{ minutes: d.minutes }}m`);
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

  return (
    <View layout={{ gap: 6 }}>
      {props.statsOpen && hasStats ? (
        <View
          layout={{ overflow: "hidden" }}
          style={{ background: theme.groupedCard, cornerRadius: 20, cornerCurve: "continuous" }}
        >
          <ScrollView layout={{ flex: undefined, maxHeight: 280 }}>
            <ScrollViewContent layout={{ flexDirection: "column", gap: 12, padding: 16 }}>
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                  {m(msg("Context & stats"))}
                </Text>
                <Pressable
                  onPress={props.onToggleStats}
                  accessibilityTitle={m(msg("Dismiss context stats"))}
                  layout={{ padding: 4 }}
                >
                  <Icon name="xmark" size={14} color={theme.muted} />
                </Pressable>
              </View>

              {contextWindow ? (
                <View
                  layout={{ gap: 6, padding: 12 }}
                  style={{ background: theme.subtle, cornerRadius: 12 }}
                >
                  <View
                    layout={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "baseline",
                    }}
                  >
                    <Text fontSize={12} color={theme.secondary}>
                      {m(msg("Context used"))}
                    </Text>
                    <Text fontSize={18} fontWeight="semibold" color={ctxColor ?? theme.foreground}>
                      {pctText ?? usedText ?? "0"}
                    </Text>
                  </View>
                  {rawPct !== null ? (
                    <View
                      layout={{ height: 6, flexDirection: "row", overflow: "hidden" }}
                      style={{ background: theme.border, cornerRadius: 3 }}
                    >
                      <View
                        layout={{ flex: rawPct }}
                        style={{ background: ctxColor ?? theme.primary, cornerRadius: 3 }}
                      />
                      <View layout={{ flex: Math.max(0, 100 - rawPct) }} />
                    </View>
                  ) : null}
                  {stats.maxTokens !== null ? (
                    <Text fontSize={12} color={theme.secondary}>
                      {m(
                        msg`${{ used: usedText ?? "0" }} / ${{ max: formatCompactTokens(stats.maxTokens, locale) }} tokens`,
                      )}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              <View layout={{ gap: 8 }}>
                <View layout={{ flexDirection: "row", gap: 8 }}>
                  <View
                    layout={{ flex: 1, gap: 2, padding: 10 }}
                    style={{ background: theme.subtle, cornerRadius: 10 }}
                  >
                    <Text fontSize={11} color={theme.secondary}>
                      {m(msg("Turns & steps"))}
                    </Text>
                    <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                      {activityParts.join(" · ") || "-"}
                    </Text>
                  </View>
                  <View
                    layout={{ flex: 1, gap: 2, padding: 10 }}
                    style={{ background: theme.subtle, cornerRadius: 10 }}
                  >
                    <Text fontSize={11} color={theme.secondary}>
                      {isLive ? m(msg("Live output rate")) : m(msg("Last turn output rate"))}
                    </Text>
                    <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                      {speedText ? `${speedText} tok/s` : "-"}
                    </Text>
                  </View>
                </View>
                <View layout={{ flexDirection: "row", gap: 8 }}>
                  <View
                    layout={{ flex: 1, gap: 2, padding: 10 }}
                    style={{ background: theme.subtle, cornerRadius: 10 }}
                  >
                    <Text fontSize={11} color={theme.secondary}>
                      {m(msg("Total tokens"))}
                    </Text>
                    <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                      {totalLabel ?? "-"}
                    </Text>
                  </View>
                  <View
                    layout={{ flex: 1, gap: 2, padding: 10 }}
                    style={{ background: theme.subtle, cornerRadius: 10 }}
                  >
                    <Text fontSize={11} color={theme.secondary}>
                      {m(msg("Avg cache hit"))}
                    </Text>
                    <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                      {stats.avgCacheHit ?? "-"}
                    </Text>
                  </View>
                </View>
              </View>

              {stats.costText ||
              stats.lastCacheHit ||
              stats.messageCount !== null ||
              stats.autoCompactThreshold !== null ? (
                <View layout={{ gap: 4 }}>
                  <View
                    layout={{ height: 0.5, marginBottom: 4 }}
                    style={{ background: theme.border }}
                  />
                  {stats.costText ? (
                    <StatRow label={m(msg("Estimated cost"))} value={stats.costText} />
                  ) : null}
                  {stats.lastCacheHit ? (
                    <StatRow label={m(msg("Last cache hit"))} value={stats.lastCacheHit} />
                  ) : null}
                  {stats.messageCount !== null ? (
                    <StatRow
                      label={m(msg("Messages"))}
                      value={stats.messageCount.toLocaleString(locale)}
                    />
                  ) : null}
                  {stats.autoCompactThreshold !== null ? (
                    <StatRow
                      label={m(msg("Auto-compact"))}
                      value={
                        stats.tokensToCompact !== null && stats.tokensToCompact > 0
                          ? m(
                              msg`${{ threshold: formatCompactTokens(stats.autoCompactThreshold, locale) }} (${{ left: formatCompactTokens(stats.tokensToCompact, locale) }} left)`,
                            )
                          : m(
                              msg`${{ threshold: formatCompactTokens(stats.autoCompactThreshold, locale) }} (reached)`,
                            )
                      }
                    />
                  ) : null}
                </View>
              ) : null}

              {durationStr || contextWindow ? (
                <View layout={{ gap: 4 }}>
                  <View
                    layout={{ height: 0.5, marginBottom: 4 }}
                    style={{ background: theme.border }}
                  />
                  {durationStr ? (
                    <StatRow label={m(msg("Turn duration"))} value={durationStr} />
                  ) : null}
                  {contextWindow &&
                  (contextWindow.inputTokens != null || contextWindow.outputTokens != null) ? (
                    <StatRow
                      label={m(msg("Input / output"))}
                      value={`${formatCompactTokens(contextWindow.inputTokens ?? 0, locale)} / ${formatCompactTokens(contextWindow.outputTokens ?? 0, locale)}`}
                    />
                  ) : null}
                  {contextWindow?.cachedInputTokens != null &&
                  contextWindow.cachedInputTokens > 0 ? (
                    <StatRow
                      label={m(msg("Cached input"))}
                      value={formatCompactTokens(contextWindow.cachedInputTokens, locale)}
                    />
                  ) : null}
                  {stats.maxTokens !== null && stats.remainingTokens !== null ? (
                    <StatRow
                      label={m(msg("Limit / remaining"))}
                      value={`${formatCompactTokens(stats.maxTokens, locale)} / ${formatCompactTokens(stats.remainingTokens, locale)}`}
                    />
                  ) : null}
                </View>
              ) : null}
            </ScrollViewContent>
          </ScrollView>
        </View>
      ) : null}

      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingLeft: 4,
          paddingRight: 4,
        }}
      >
        {hasQuota ? (
          <Pressable
            onPress={props.onOpenUsageLimits}
            accessibilityTitle={m(msg("Usage limits"))}
            layout={{
              minHeight: 32,
              flexShrink: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 5,
              paddingBottom: 5,
            }}
            style={{ background: theme.subtle, cornerRadius: 999 }}
          >
            <ConcentricRingGlyph
              outerColor={isDual ? longColor : shortColor}
              innerColor={isDual ? shortColor : null}
            />
            {isDual && shortDisplayed !== null && longDisplayed !== null ? (
              <Text
                fontSize={11}
                fontWeight="medium"
                color={
                  shortLeft !== null && resolveQuotaTone(shortLeft) !== "normal"
                    ? shortColor
                    : theme.foreground
                }
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flexShrink: 1 }}
              >
                {`${shortTag ? `${shortTag} ` : ""}${shortDisplayed}% · ${longTag ? `${longTag} ` : ""}${longDisplayed}%`}
              </Text>
            ) : (
              <Text
                fontSize={11}
                fontWeight="medium"
                color={
                  shortLeft !== null && resolveQuotaTone(shortLeft) !== "normal"
                    ? shortColor
                    : theme.foreground
                }
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flexShrink: 1 }}
              >
                {shortDisplayed !== null ? `${shortDisplayed}%` : m(msg("Usage"))}
              </Text>
            )}
          </Pressable>
        ) : (
          <View />
        )}

        {hasStats ? (
          <Pressable
            onPress={props.onToggleStats}
            accessibilityTitle={m(msg("Context & stats"))}
            layout={{
              minHeight: 32,
              flexShrink: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 5,
              paddingBottom: 5,
            }}
            style={{ background: theme.subtle, cornerRadius: 999 }}
          >
            {ctxSummary ? (
              <Text
                fontSize={11}
                fontWeight="medium"
                color={ctxColor ?? theme.secondary}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flexShrink: 1 }}
              >
                {ctxSummary}
              </Text>
            ) : null}
            {ctxSummary && speedText ? (
              <Text fontSize={11} color={theme.secondary}>
                ·
              </Text>
            ) : null}
            {speedText ? (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                {showLiveDot ? (
                  <View
                    layout={{ width: 6, height: 6 }}
                    style={{ background: theme.primary, cornerRadius: 3 }}
                  />
                ) : null}
                <Text
                  fontSize={11}
                  fontWeight="medium"
                  color={showLiveDot ? theme.foreground : theme.secondary}
                  numberOfLines={1}
                  iosRenderer="label"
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
