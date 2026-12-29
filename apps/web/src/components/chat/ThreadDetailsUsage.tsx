import { useAtomValue } from "@effect/atom-react";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  nextPoolReset,
  pairUsageWindows,
  parseProjectionTimestamp,
  poolSources,
  resolveContextStrokeColor,
  resolveQuotaStrokeColor,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
  windowShortTag,
  type UsageWindowLike,
} from "@t3tools/client-runtime/state/usage-telemetry";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import * as Arr from "effect/Array";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, TrendingUpIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { AccountChip, accountInitials } from "../usage/UsageLimitsPooled";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { ContextStatsPopoverCard, UsageRingSvg } from "./UsageTelemetryRings";

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

const RING_ACCENT_COLOR = "var(--app-theme-accent, currentColor)";

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

export type UsageTone = "error" | "warning" | null;

function limitTone(left: number, ahead: boolean): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

function limitValueColor(tone: UsageTone) {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";
}

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

type DetailsWindow = ServerProviderUsageWindow | LimitPoolWindow;

function resolveShortTag(
  window: UsageWindowLike,
  m: ReturnType<typeof useMessages>,
): string | null {
  const tag = windowShortTag(window);
  if (!tag) return null;
  return tag.kind === "literal" ? tag.text : m(tag.message);
}

function limitReading(window: DetailsWindow, now: number, showUsed: boolean) {
  const pool = "members" in window ? window : null;
  const weeklyMembers =
    pool?.kind === "weekly" && pool.columns.length > 1
      ? pool.columns.filter((column) => column.window !== null)
      : null;
  let left = pool ? pool.remainingPercent : remainingPercent(window);
  if (weeklyMembers) {
    // The Usage page weights some plans by capacity. Here each reporting account counts once.
    const used = weeklyMembers.reduce((sum, member) => sum + member.window.usedPercent, 0);
    left = Math.round(100 - used / weeklyMembers.length);
  }
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const ahead =
    pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  const tone = limitTone(left, ahead);
  return { window, pool, weeklyMembers, left, displayed, pace, timeLeft, next, ahead, tone };
}

type LimitReading = ReturnType<typeof limitReading>;

function useWindowMeta(input: {
  readonly reading: LimitReading;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { reading, member, now, accountLabel, showUsed } = input;
  const { window, pool, left, displayed, pace, timeLeft, next } = reading;
  const accounts = pool?.members.length ?? 1;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? gt`Account ${{ initials: accountInitials(chip) }}` : name;
  const sourceLabels = from
    ? [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])]
    : [];
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  const resetAt = resetsAt ? parseProjectionTimestamp(resetsAt) : Number.NaN;
  const reset =
    resetsAt && Number.isFinite(resetAt) && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const timing = [
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    reset
      ? accounts > 1 && next
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  const account = identity || accountLabel;
  const details = account ? [account, ...timing] : timing;
  const title = showUsed
    ? accounts > 1
      ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
    : accounts > 1
      ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
      : gt`${{ label: window.label }}: ${{ left }}% left`;
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const ariaParts = [
    accounts > 1 ? title : gt`${{ label: window.label }}: ${{ value: ariaValue }}`,
    ...timing,
    ...(account ? [account] : []),
  ];
  return { name, chip, title, details, ariaParts };
}

function DualRingRow({
  anchor,
  title,
  shortReading,
  longReading,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly title: string;
  readonly shortReading: LimitReading;
  readonly longReading: LimitReading;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const shortColor = resolveQuotaStrokeColor(shortReading.left, false, shortReading.ahead);
  const longColor = resolveQuotaStrokeColor(longReading.left, true, longReading.ahead);
  const shortTag = resolveShortTag(shortReading.window, m);
  const longTag = resolveShortTag(longReading.window, m);
  const shortMeta = useWindowMeta({
    reading: shortReading,
    now,
    accountLabel,
    showUsed,
  });
  const longMeta = useWindowMeta({
    reading: longReading,
    now,
    accountLabel,
    showUsed,
  });
  const ariaLabel = [...shortMeta.ariaParts, ...longMeta.ariaParts].join(". ");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            aria-label={ariaLabel}
            className="group flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-left no-underline outline-none transition-colors hover:bg-black/[0.06] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.09]"
          />
        }
      >
        <span className="inline-flex w-9 shrink-0 items-center justify-center">
          <UsageRingSvg
            size={32}
            outerPct={longReading.displayed}
            innerPct={shortReading.displayed}
            outerColor={longColor}
            innerColor={shortColor}
            stroke={3.2}
            gap={1.8}
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-xs leading-4.5 font-medium text-foreground">{title}</span>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs leading-4 text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: shortColor }}
              />
              {shortTag ? <span>{shortTag}</span> : null}
              <span
                className={cn(
                  "inline-flex items-center gap-0.5 font-semibold",
                  limitValueColor(shortReading.tone),
                )}
              >
                {shortReading.ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
                {shortReading.displayed}%
              </span>
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: longColor }}
              />
              {longTag ? <span>{longTag}</span> : null}
              <span
                className={cn(
                  "inline-flex items-center gap-0.5 font-semibold",
                  limitValueColor(longReading.tone),
                )}
              >
                {longReading.ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
                {longReading.displayed}%
              </span>
            </span>
          </div>
        </div>
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-2 py-0.5 text-muted-foreground">
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">{shortMeta.title}</span>
            {shortMeta.details.map((detail) => (
              <span key={detail}>{detail}</span>
            ))}
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">{longMeta.title}</span>
            {longMeta.details.map((detail) => (
              <span key={detail}>{detail}</span>
            ))}
          </div>
          <span className="text-2xs">{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function SingleRingRow({
  anchor,
  title,
  reading,
  member,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly title: string;
  readonly reading: LimitReading;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const color = resolveQuotaStrokeColor(
    reading.left,
    reading.window.kind === "weekly",
    reading.ahead,
  );
  const meta = useWindowMeta({
    reading,
    ...(member ? { member } : {}),
    now,
    accountLabel,
    showUsed,
  });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            onClick={openUsageLimits}
            aria-label={meta.ariaParts.join(". ")}
            className="group flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-left no-underline outline-none transition-colors hover:bg-black/[0.06] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.09]"
          />
        }
      >
        <span className="inline-flex w-9 shrink-0 items-center justify-center">
          <UsageRingSvg
            size={member ? 28 : 32}
            outerPct={reading.displayed}
            innerPct={null}
            outerColor={color}
            stroke={3.0}
          />
        </span>
        <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4.5 font-medium text-foreground">
            <span className="truncate">{title}</span>
            {meta.chip ? (
              <AccountChip email={meta.chip} />
            ) : meta.name ? (
              <span className="truncate font-normal text-muted-foreground">{meta.name}</span>
            ) : null}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 text-xs font-semibold tabular-nums",
              limitValueColor(reading.tone),
            )}
          >
            {reading.ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
            {reading.displayed}%
          </span>
        </div>
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16} describesTrigger={false}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="font-medium text-foreground">{meta.title}</span>
          {meta.details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          <span className="text-2xs">{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  sources,
  cwd,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = resolveProvidersForCwd(
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    cwd,
  );
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limitsRef = useRef<HTMLDivElement>(null);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);

  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const limits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const notice = limits && limitsNotice(limits, m);
  const windows: readonly DetailsWindow[] =
    resolved?.kind === "pool" ? resolved.windows : notice ? [] : (limits?.windows ?? []);
  const rows = [
    ...windows.map((window) => ({
      key: `${window.kind}:${window.id}`,
      groupScope: "primary",
      window,
      accountLabel: undefined,
      driver: "members" in window ? window.members[0]?.account.driver : provider?.driver,
    })),
    ...quotas.map((quota) => ({
      key: quota.key,
      groupScope: quota.accountKey,
      window: quota.window as DetailsWindow,
      accountLabel: quota.accountLabel,
      driver: provider?.driver,
    })),
  ];

  const groups = Object.entries(
    Arr.groupBy(rows, ({ driver, groupScope, accountLabel }) =>
      JSON.stringify([driver, groupScope, accountLabel]),
    ),
  ).map(([key, group]) => {
    const readings = group.map(({ key: rowKey, window }) => ({
      key: rowKey,
      reading: limitReading(window, now, showUsed),
    }));
    const { driver, accountLabel } = group[0];
    const weeklyLimits = readings.filter(
      ({ reading }) =>
        reading.window.kind === "weekly" &&
        (accountLabel !== undefined ||
          driver !== "claudeAgent" ||
          reading.window.id === "seven_day"),
    );
    return { key, group, readings, weeklyLimits };
  });

  const [saved, setCollapsed] = useLocalStorage(
    `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`,
    {},
    CollapsedLimitGroups,
  );
  function collapsedGroups(value: typeof saved) {
    if (!isLegacyCollapsed(value)) return value;
    // The old array implicitly marked every other visible group as open.
    return Object.fromEntries([
      ...groups.map(({ key }) => [key, false] as const),
      ...value.map((key) => [key, true] as const),
    ]);
  }
  const collapsed = collapsedGroups(saved);
  if (!resolved && quotas.length === 0) return null;

  const quotaFallback = gt({ context: "fallback label for unnamed quota pool" })`Quota`;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows={
        limits?.needsUsageAccess || rows.length === 0 ? true : undefined
      }
    >
      <div
        ref={limitsRef}
        className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1 text-xs"
      >
        {limits?.needsUsageAccess && providerInstanceId !== null ? (
          <UsageAccessRow
            environmentId={environmentId}
            instanceId={providerInstanceId}
            providers={providers}
          />
        ) : notice && quotas.length === 0 ? (
          <UsageRow
            label={gt({ context: "usage limits row label" })`Limits`}
            fill={null}
            tone={null}
            value={gt`Unavailable`}
            description={[notice]}
            tooltip={<span className="text-foreground">{notice}</span>}
            opensUsage
          />
        ) : null}

        {groups.map(({ key, group, readings, weeklyLimits }) => {
          const { driver, accountLabel, window: first } = group[0];
          const pool = "members" in first ? first : null;
          const label =
            (driver === provider?.driver && !pool && provider?.displayName?.trim()) ||
            (driver ? (providerClients.get(driver)?.label ?? driver) : gt`Usage limits`);
          const count = pool?.columns.length ?? 1;
          const [weekly] = weeklyLimits;
          const summary = weekly ? [weekly] : readings.length > 3 ? readings.slice(0, 2) : readings;
          const overflow = (weekly ? weeklyLimits : readings).length - summary.length;

          // Keep multi-account weekly member pools expanded per member; pair all remaining
          // windows within this account group into 5h/7d dual rings.
          const readingByWindow = new Map(readings.map((entry) => [entry.reading.window, entry]));
          const expandedMemberEntries = readings.filter(
            ({ reading }) => reading.weeklyMembers !== null,
          );
          const pairableWindows = readings
            .filter(({ reading }) => reading.weeklyMembers === null)
            .map(({ reading }) => reading.window);
          const pairedItems = pairUsageWindows(pairableWindows, false, key);
          const primaryHeaderItem = pairedItems[0] ?? null;

          return (
            <Collapsible
              key={key}
              open={!(collapsed[key] ?? Boolean(weekly))}
              onOpenChange={(open) =>
                setCollapsed((current) => ({ ...collapsedGroups(current), [key]: !open }))
              }
              className="col-span-3 min-w-0"
            >
              <CollapsibleTrigger render={<ThreadDetailsControl />} className="group/limits">
                {driver ? (
                  <ProviderInstanceIcon
                    driverKind={driver}
                    displayName={label}
                    iconClassName="size-4"
                  />
                ) : null}
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate">{label}</span>
                  {weekly ? (
                    <span className="truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:hidden">
                      {weekly.reading.window.label}
                    </span>
                  ) : null}
                  {accountLabel ? (
                    <span className="truncate text-xs font-normal text-muted-foreground">
                      {accountLabel}
                    </span>
                  ) : count > 1 ? (
                    <span className="hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline">
                      {m(
                        msg`${plural(
                          { count },
                          {
                            one: part`${{ count }} account`,
                            other: part`${{ count }} accounts`,
                          },
                        )}`,
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                      weekly ? "gap-1.5" : "gap-2",
                    )}
                  >
                    {primaryHeaderItem?.kind === "dual"
                      ? (() => {
                          const shortR = readingByWindow.get(
                            primaryHeaderItem.shortWindow,
                          )?.reading;
                          const longR = readingByWindow.get(primaryHeaderItem.longWindow)?.reading;
                          return shortR && longR ? (
                            <UsageRingSvg
                              size={15}
                              outerPct={longR.displayed}
                              innerPct={shortR.displayed}
                              outerColor={resolveQuotaStrokeColor(longR.left, true, longR.ahead)}
                              innerColor={resolveQuotaStrokeColor(shortR.left, false, shortR.ahead)}
                              stroke={1.8}
                              gap={1.3}
                            />
                          ) : null;
                        })()
                      : null}
                    {summary.map(({ key: itemKey, reading: { window, displayed, tone } }) => (
                      <span key={itemKey} className={limitValueColor(tone)}>
                        {!weekly && <span className="sr-only">{window.label} </span>}
                        {displayed}%
                      </span>
                    ))}
                    {overflow > 0 ? (
                      <span className="text-muted-foreground">+{overflow}</span>
                    ) : null}
                  </span>
                  <span className="sr-only group-aria-expanded/limits:hidden">
                    {showUsed
                      ? gt({ context: "consumed usage" })`Used`
                      : gt({ context: "remaining usage" })`Left`}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                      "-rotate-90 transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
                    )}
                  />
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="flex flex-col gap-1 px-0.5 pt-1">
                  {pairedItems.map((item) => {
                    const title = item.baseTitle || quotaFallback;
                    if (item.kind === "dual") {
                      const shortEntry = readingByWindow.get(item.shortWindow);
                      const longEntry = readingByWindow.get(item.longWindow);
                      if (!shortEntry || !longEntry) return null;
                      return (
                        <DualRingRow
                          key={item.key}
                          anchor={limitsRef}
                          title={title}
                          shortReading={shortEntry.reading}
                          longReading={longEntry.reading}
                          now={now}
                          accountLabel={accountLabel}
                          showUsed={showUsed}
                        />
                      );
                    }
                    const singleEntry = readingByWindow.get(item.window);
                    if (!singleEntry) return null;
                    return (
                      <SingleRingRow
                        key={item.key}
                        anchor={limitsRef}
                        title={title}
                        reading={singleEntry.reading}
                        now={now}
                        accountLabel={accountLabel}
                        showUsed={showUsed}
                      />
                    );
                  })}
                  {expandedMemberEntries.flatMap(({ key: entryKey, reading }) =>
                    (reading.weeklyMembers ?? []).map((member) => (
                      <SingleRingRow
                        key={JSON.stringify([entryKey, member.account.key])}
                        anchor={limitsRef}
                        title={member.window.label}
                        reading={limitReading(member.window, now, showUsed)}
                        member={member}
                        now={now}
                        accountLabel={accountLabel}
                        showUsed={showUsed}
                      />
                    )),
                  )}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          );
        })}
      </div>
    </ThreadDetailsSection>
  );
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/** The thread's context window ring with hover/click stats popover. */
export function ThreadDetailsContext({
  usage,
  threadRef = null,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly threadRef?: ScopedThreadRef | null;
}) {
  const [open, setOpen] = useState(false);
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const gt = useGT();
  const locale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  const valueStr =
    maxTokens !== null
      ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
      : usedTokens;
  const col = used === null ? "currentColor" : resolveContextStrokeColor(used);
  const ringCol = used !== null && col === "currentColor" ? RING_ACCENT_COLOR : col;

  const label = gt({ context: "context window row label" })`Context`;
  const ariaValue = used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`;
  // NVDA splits browse mode lines at 100 characters, so the spoken details stay concise.
  const description = [
    maxTokens !== null
      ? gt`${{ used: usedTokens }} of ${{ max: formatContextWindowTokens(maxTokens, locale) }} tokens`
      : null,
    inputTokens !== null
      ? gt`Input: ${{ tokens: formatContextWindowTokens(inputTokens, locale) }}`
      : null,
    inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > 0
      ? gt({
          context: "input tokens read from the cache",
        })`Cached: ${{ tokens: formatContextWindowTokens(cachedInputTokens, locale) }}`
      : null,
    outputTokens !== null
      ? gt`Output: ${{ tokens: formatContextWindowTokens(outputTokens, locale) }}`
      : null,
    threshold !== null && threshold > 0
      ? gt({
          context: "token count at which the context is compacted automatically",
        })`Compacts at ${{ tokens: formatContextWindowTokens(threshold, locale) }}`
      : null,
  ].filter((detail) => detail !== null);
  const accessibleName = [gt`${{ label }}: ${{ value: ariaValue }}`, ...description].join(". ");

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
    >
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          openOnHover
          delay={80}
          closeDelay={160}
          nativeButton={false}
          render={
            <div
              role="button"
              tabIndex={0}
              aria-label={accessibleName}
              className="flex min-h-12 w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-black/[0.06] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.06] dark:hover:bg-white/[0.09] dark:data-popup-open:bg-white/[0.09]"
            />
          }
        >
          <span className="inline-flex w-9 shrink-0 items-center justify-center">
            <UsageRingSvg
              size={32}
              outerPct={used ?? 0}
              innerPct={null}
              outerColor={ringCol}
              stroke={3.2}
              trackOpacity={0.18}
            />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-xs leading-4.5 font-medium text-foreground">
              {label}
            </span>
            <span className="text-xs leading-4 text-muted-foreground tabular-nums">{valueStr}</span>
          </div>
          {used !== null ? (
            <span
              className="shrink-0 text-xs font-semibold text-foreground tabular-nums"
              style={used >= 75 ? { color: col } : undefined}
            >
              {used}%
            </span>
          ) : null}
        </PopoverTrigger>
        <PopoverPopup
          side="left"
          align="center"
          sideOffset={12}
          padding="none"
          aria-label={gt`Context & stats`}
        >
          {open ? <ContextStatsPopoverCard usage={usage} threadRef={threadRef} /> : null}
        </PopoverPopup>
      </Popover>
    </ThreadDetailsSection>
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader reads after the value, as part of the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  // A description is only read on focus, so NVDA browse mode would skip these details.
  const rowProps = {
    "aria-label": [gt`${{ label }}: ${{ value: ariaValue }}`, ...description].join(". "),
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? (
            <Link to="/usage" onClick={openUsageLimits} {...rowProps} />
          ) : (
            // Without a role, NVDA browse mode ignores the label and reads the visible text.
            <div role="img" tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  "forced-colors:bg-[Highlight]",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16} describesTrigger={description.length === 0}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
