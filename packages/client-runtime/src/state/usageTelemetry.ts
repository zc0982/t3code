import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  antigravityWindowLimitsModel,
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  remainingPercent,
  sortUsageWindows,
  windowLimitsModel,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { msg, type Msg } from "gt-i18n";

import { scopedThreadKey } from "../environment/index.ts";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "./contextWindow.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

export type UsageWindowLike = Pick<
  ServerProviderUsageWindow,
  "id" | "kind" | "label" | "resetsAt" | "windowDurationMins" | "modelIds" | "providerIds"
> & {
  readonly usedPercent?: number | undefined;
  readonly remainingPercent?: number | undefined;
  readonly members?: LimitPoolWindow["members"] | undefined;
  readonly resets?: LimitPoolWindow["resets"] | undefined;
};

export type UsageWindowClass = "short" | "long" | "month" | "unknown";

export type UsageWindowShortTag =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "msg"; readonly message: string | Msg };

export type PairedUsageItem<T extends UsageWindowLike = UsageWindowLike> =
  | {
      readonly kind: "dual";
      readonly key: string;
      /** Empty string when the label carried only a duration (caller falls back to localized "Quota"). */
      readonly baseTitle: string;
      readonly shortWindow: T;
      readonly longWindow: T;
    }
  | {
      readonly kind: "single";
      readonly key: string;
      readonly baseTitle: string;
      readonly window: T;
    };

export type TelemetryTone = "error" | "warning" | "normal";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

export interface ResolvedHttpQuotaRow {
  readonly key: string;
  readonly accountKey: string;
  readonly accountLabel: string;
  readonly window: ServerProviderUsageWindow;
}

export interface UsageWindowGroup<T extends UsageWindowLike = UsageWindowLike> {
  readonly key: string;
  readonly driver: ProviderDriverKind | undefined;
  readonly accountLabel: string | undefined;
  readonly windows: readonly T[];
  readonly paired: readonly PairedUsageItem<T>[];
}

const QUOTA_SHORT_COLOR = "#2F855A";
const QUOTA_LONG_COLOR = "#D4714E";
const TELEMETRY_WARNING_COLOR = "#D97706";
const TELEMETRY_ERROR_COLOR = "#DC2626";

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
): readonly ResolvedHttpQuotaRow[] {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountKey: JSON.stringify([source.id, account.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: Pick<LimitPoolWindow, "members" | "resets">, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes).map((account) =>
      account.driver === "antigravity"
        ? {
            ...account,
            usageLimits: {
              ...account.usageLimits,
              windows: account.usageLimits.windows.filter((window) =>
                antigravityWindowLimitsModel(window, model),
              ),
            },
          }
        : account,
    ),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}

function usageWindowDurationMins(window: UsageWindowLike): number | null {
  if (
    typeof window.windowDurationMins === "number" &&
    Number.isFinite(window.windowDurationMins) &&
    window.windowDurationMins > 0
  ) {
    return window.windowDurationMins;
  }
  if (Array.isArray(window.members)) {
    for (const member of window.members) {
      const mins = member.window.windowDurationMins;
      if (typeof mins === "number" && Number.isFinite(mins) && mins > 0) return mins;
    }
  }
  return null;
}

export function usageWindowResetsAt(window: UsageWindowLike, now: number): string | undefined {
  if (Array.isArray(window.members) && Array.isArray(window.resets)) {
    return nextPoolReset({ members: window.members, resets: window.resets }, now)?.member.window
      .resetsAt;
  }
  return window.resetsAt;
}

export function usageWindowLeftPercent(window: UsageWindowLike | LimitPoolWindow): number {
  if ("remainingPercent" in window && typeof window.remainingPercent === "number") {
    return Math.round(Math.max(0, Math.min(100, window.remainingPercent)));
  }
  if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) {
    return remainingPercent({
      id: window.id,
      kind: window.kind,
      label: window.label,
      usedPercent: window.usedPercent,
    });
  }
  return 0;
}

export function resolveQuotaTone(leftPct: number, ahead = false): TelemetryTone {
  if (leftPct <= 10) return "error";
  if (leftPct <= 20 || ahead) return "warning";
  return "normal";
}

export function resolveQuotaStrokeColor(leftPct: number, isOuter: boolean, ahead = false): string {
  const tone = resolveQuotaTone(leftPct, ahead);
  if (tone === "error") return TELEMETRY_ERROR_COLOR;
  if (tone === "warning") return TELEMETRY_WARNING_COLOR;
  return isOuter ? QUOTA_LONG_COLOR : QUOTA_SHORT_COLOR;
}

export function resolveContextTone(usedPct: number): TelemetryTone {
  if (usedPct > 85) return "error";
  if (usedPct >= 75) return "warning";
  return "normal";
}

export function resolveContextStrokeColor(usedPct: number): string {
  const tone = resolveContextTone(usedPct);
  if (tone === "error") return TELEMETRY_ERROR_COLOR;
  if (tone === "warning") return TELEMETRY_WARNING_COLOR;
  return "currentColor";
}

export function classifyUsageWindow(window: UsageWindowLike): UsageWindowClass {
  const mins = usageWindowDurationMins(window);
  if (mins !== null) {
    if (mins <= 24 * 60) return "short";
    if (mins <= 14 * 24 * 60) return "long";
    return "month";
  }
  const text = `${window.id} ${window.label}`.toLowerCase();
  if (/(?:5[- ]?hour|\b5h\b|session|hourly|\b1[- ]?h(?:our)?\b|short)/.test(text)) {
    return "short";
  }
  if (/(?:weekly|7[- ]?day|\b7d\b|long)/.test(text)) {
    return "long";
  }
  if (/(?:monthly|30[- ]?day|\b30d\b)/.test(text)) {
    return "month";
  }
  if (window.kind === "session") return "short";
  if (window.kind === "weekly") return "long";
  if (window.kind === "monthly") return "month";
  return "unknown";
}

const SESSION_TAG_MSG = msg("Session");
const SHORT_TAG_MSG = msg("Short");
const LONG_TAG_MSG = msg("Long");

export function windowShortTag(window: UsageWindowLike): UsageWindowShortTag | null {
  const mins = usageWindowDurationMins(window);
  if (mins !== null) {
    if (mins % (24 * 60) === 0) return { kind: "literal", text: `${mins / (24 * 60)}d` };
    if (mins % 60 === 0) return { kind: "literal", text: `${mins / 60}h` };
    return { kind: "literal", text: `${mins}m` };
  }
  const text = `${window.id} ${window.label}`.toLowerCase();
  const hMatch = /\b(\d+)[- ]?h(?:ours?)?\b/.exec(text);
  if (hMatch) {
    const hours = Number(hMatch[1]);
    return { kind: "literal", text: hours === 24 ? "1d" : `${hours}h` };
  }
  if (/\bhourly\b/.test(text)) return { kind: "literal", text: "1h" };
  const dMatch = /\b(\d+)[- ]?d(?:ays?)?\b/.exec(text);
  if (dMatch) return { kind: "literal", text: `${Number(dMatch[1])}d` };
  if (/\bdaily\b/.test(text)) return { kind: "literal", text: "1d" };
  if (/\bweekly\b/.test(text)) return { kind: "literal", text: "7d" };
  if (/\bmonthly\b/.test(text)) return { kind: "literal", text: "30d" };
  if (/\bsession\b/.test(text)) return { kind: "msg", message: SESSION_TAG_MSG };
  if (/\bshort\b/.test(text)) return { kind: "msg", message: SHORT_TAG_MSG };
  if (/\blong\b/.test(text)) return { kind: "msg", message: LONG_TAG_MSG };
  if (window.kind === "weekly") return { kind: "literal", text: "7d" };
  if (window.kind === "monthly") return { kind: "literal", text: "30d" };
  if (window.kind === "session") return { kind: "msg", message: SESSION_TAG_MSG };
  return null;
}

function baseWindowName(label: string | null | undefined): string {
  return String(label ?? "")
    .replace(
      /\s*[·•\-–(]?\s*(?:\d+[- ]?hours?|\d+h|hourly|session|weekly|\d+[- ]?days?|\d+d|daily|monthly)\s*\)?/gi,
      "",
    )
    .replace(/\s*[·•\-–]+\s*$/g, "")
    .replace(/^\s*[·•\-–]+\s*/g, "")
    .trim();
}

function normalizedModelIds(window: UsageWindowLike): readonly string[] | null {
  if (window.modelIds === undefined) return null;
  return window.modelIds.map((id) => String(id).trim().toLowerCase());
}

function normalizedProviderIds(window: UsageWindowLike): readonly string[] | null {
  if (window.providerIds === undefined) return null;
  return window.providerIds.map((id) => String(id).trim().toLowerCase());
}

function sameStringSet(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.every((id) => b.includes(id)) && b.every((id) => a.includes(id));
}

export function pairedItemWindows<T extends UsageWindowLike>(
  item: PairedUsageItem<T>,
): readonly T[] {
  return item.kind === "dual" ? [item.shortWindow, item.longWindow] : [item.window];
}

/**
 * Pairs same-pool short (e.g. 5h/session) and long (e.g. 7d/weekly) windows into dual rings.
 * Extra windows in the same pool (such as monthly) remain single rings without breaking the pair.
 */
export function pairUsageWindows<T extends UsageWindowLike>(
  windows: Iterable<T>,
  forSelectedModel = false,
  keyPrefix = "",
): readonly PairedUsageItem<T>[] {
  const groups = new Map<string, T[]>();
  for (const window of windows) {
    const base = baseWindowName(window.label);
    const list = groups.get(base);
    if (list) list.push(window);
    else groups.set(base, [window]);
  }
  const prefix = keyPrefix ? `${keyPrefix}:` : "";
  const result: PairedUsageItem<T>[] = [];
  for (const [base, list] of groups) {
    const shorts = list.filter((w) => classifyUsageWindow(w) === "short");
    const longs = list.filter((w) => classifyUsageWindow(w) === "long");
    const shortWindow = shorts.length === 1 ? shorts[0] : undefined;
    const longWindow = longs.length === 1 ? longs[0] : undefined;
    const scopeMatches =
      shortWindow !== undefined &&
      longWindow !== undefined &&
      (forSelectedModel ||
        (sameStringSet(normalizedModelIds(shortWindow), normalizedModelIds(longWindow)) &&
          sameStringSet(normalizedProviderIds(shortWindow), normalizedProviderIds(longWindow))));

    if (scopeMatches && shortWindow && longWindow) {
      let emittedDual = false;
      for (const window of list) {
        if (window === shortWindow || window === longWindow) {
          if (!emittedDual) {
            emittedDual = true;
            result.push({
              kind: "dual",
              key: `${prefix}${shortWindow.id}:${longWindow.id}`,
              baseTitle: base,
              shortWindow,
              longWindow,
            });
          }
          continue;
        }
        result.push({
          kind: "single",
          key: `${prefix}${window.id}`,
          baseTitle: window.label || base,
          window,
        });
      }
      continue;
    }

    for (const window of list) {
      result.push({
        kind: "single",
        key: `${prefix}${window.id}`,
        baseTitle: window.label || base,
        window,
      });
    }
  }
  return result;
}

const MODEL_FAMILIES = [
  /^(claude|opus|sonnet|haiku|3p)$/,
  /^(gpt|codex|openai|o1|o3|o4|3p)$/,
  /^(gemini|neon|argon|carbon|hydrogen|flash)$/,
] as const;

const MODEL_VARIANT_RE =
  /^(argon|neon|carbon|hydrogen|flash|opus|sonnet|haiku|spark|mini|nano|pro|ultra)$/;

function splitWords(text: string): string[] {
  return text.split(/[^a-z0-9]+/).filter(Boolean);
}

function windowAppliesToModel(
  window: UsageWindowLike,
  rawModel: string,
  driver?: ProviderDriverKind | undefined,
): boolean {
  const model = rawModel.trim().toLowerCase();
  if (!model) return true;
  const assignedModels = normalizedModelIds(window);
  if (assignedModels !== null) {
    if (!assignedModels.includes(model)) return false;
  }
  const assignedProviders = normalizedProviderIds(window);
  if (assignedProviders !== null) {
    const prefix = model.split("/")[0] ?? "";
    if (!assignedProviders.includes(prefix)) return false;
  }
  if (driver === "claudeAgent") {
    return windowLimitsModel({ id: window.id }, rawModel);
  }
  if (driver === "antigravity") {
    return antigravityWindowLimitsModel({ id: window.id }, rawModel);
  }
  if (driver === "opencode") {
    if (window.id.startsWith("go_") && !model.startsWith("opencode-go/")) return false;
  }
  return true;
}

export function selectPrimaryQuotaForModel<T extends UsageWindowLike>(
  windows: readonly T[],
  activeModel: string | null | undefined,
  driver?: ProviderDriverKind | undefined,
): PairedUsageItem<T> | null {
  const rawModel = String(activeModel ?? "").trim();
  const model = rawModel.toLowerCase();
  if (!model || windows.length === 0) return null;
  const modelWords = splitWords(model);
  const modelFamilies = MODEL_FAMILIES.filter((family) =>
    modelWords.some((word) => family.test(word)),
  );
  const priorities = new Map<T, number>();
  for (const window of windows) {
    if (!windowAppliesToModel(window, rawModel, driver)) continue;
    const assignedModels = normalizedModelIds(window);
    if (assignedModels !== null) {
      if (assignedModels.includes(model)) priorities.set(window, 4);
      continue;
    }
    const assignedProviders = normalizedProviderIds(window);
    if (assignedProviders !== null) {
      priorities.set(window, 3);
      continue;
    }
    const poolWords = splitWords(`${window.label} ${window.id}`.toLowerCase());
    const poolFamilies = MODEL_FAMILIES.filter((family) =>
      poolWords.some((word) => family.test(word)),
    );
    const poolVariants = poolWords.filter((word) => MODEL_VARIANT_RE.test(word));
    const matchesFamily = poolFamilies.some((family) => modelFamilies.includes(family));
    const matchesVariant = poolVariants.some((word) => modelWords.includes(word));
    if (
      (poolFamilies.length > 0 && !matchesFamily) ||
      (poolVariants.length > 0 && !matchesVariant)
    ) {
      continue;
    }
    priorities.set(window, matchesVariant ? 3 : matchesFamily ? 2 : 1);
  }

  let winners: PairedUsageItem<T>[] = [];
  let best = 0;
  for (const item of pairUsageWindows(priorities.keys(), true)) {
    const priority = Math.max(...pairedItemWindows(item).map((w) => priorities.get(w) ?? 0));
    const score = 2 * priority + Number(item.kind === "dual");
    if (score > best) {
      best = score;
      winners = [item];
    } else if (score === best) {
      winners.push(item);
    }
  }
  if (winners.length <= 1) return winners[0] ?? null;
  const firstWinner = winners[0];
  if (!firstWinner) return null;
  const name = baseWindowName(firstWinner.baseTitle);
  if (!winners.every((item) => baseWindowName(item.baseTitle) === name)) return null;
  return (
    winners.find(
      (item) => item.kind === "single" && classifyUsageWindow(item.window) === "short",
    ) ??
    winners.find((item) => item.kind === "single" && classifyUsageWindow(item.window) === "long") ??
    firstWinner
  );
}

export interface ResolvedComposerQuota {
  readonly groups: readonly UsageWindowGroup<UsageWindowLike>[];
  readonly primary: PairedUsageItem<UsageWindowLike> | null;
  readonly activeQuota: PairedUsageItem<UsageWindowLike> | null;
  readonly providerName: string;
}

/**
 * Resolves account-scoped quota groups and the primary ring for a composer across
 * instance limits, Hub pools, and HTTP quota sources without merging distinct accounts.
 */
export function resolveComposerQuotaSummary(input: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly activeModel: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}): ResolvedComposerQuota {
  const { providerInstanceId, activeModel, providers, sources, now } = input;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const providerName = provider?.displayName?.trim() ?? "";
  const resolved = resolveThreadDetailsLimits(
    providerInstanceId,
    activeModel,
    providers,
    sources,
    now,
  );
  const httpQuotas = resolveThreadHttpQuotas(providerInstanceId, sources);
  const instanceLimits = resolved?.kind === "instance" ? resolved.limits : undefined;
  const unavailable = instanceLimits ? limitsNotice(instanceLimits) : null;

  const groups: UsageWindowGroup<UsageWindowLike>[] = [];
  const primaryWindows: readonly UsageWindowLike[] =
    resolved?.kind === "pool"
      ? resolved.windows
      : unavailable !== null
        ? []
        : (instanceLimits?.windows ?? []);
  if (primaryWindows.length > 0) {
    const key = resolved?.kind === "pool" ? "pool" : "instance";
    groups.push({
      key,
      driver: provider?.driver,
      accountLabel: undefined,
      windows: primaryWindows,
      paired: pairUsageWindows(primaryWindows, false, key),
    });
  }

  const httpByAccount = new Map<
    string,
    { accountLabel: string; windows: ServerProviderUsageWindow[] }
  >();
  for (const row of httpQuotas) {
    const existing = httpByAccount.get(row.accountKey);
    if (existing) {
      existing.windows.push(row.window);
    } else {
      httpByAccount.set(row.accountKey, {
        accountLabel: row.accountLabel,
        windows: [row.window],
      });
    }
  }
  for (const [accountKey, entry] of httpByAccount) {
    groups.push({
      key: `http:${accountKey}`,
      driver: provider?.driver,
      accountLabel: entry.accountLabel,
      windows: entry.windows,
      paired: pairUsageWindows(entry.windows, false, `http:${accountKey}`),
    });
  }

  const allPaired = groups.flatMap((group) => group.paired);
  let activeQuota: PairedUsageItem<UsageWindowLike> | null = null;
  for (const group of groups) {
    const candidate = selectPrimaryQuotaForModel(group.windows, activeModel, group.driver);
    if (candidate) {
      activeQuota = candidate;
      break;
    }
  }

  const normalizedModel = String(activeModel ?? "").trim();
  const singleApplicable =
    !normalizedModel && allPaired.length === 1
      ? allPaired[0]!
      : normalizedModel &&
          allPaired.length === 1 &&
          pairedItemWindows(allPaired[0]!).every((w) =>
            windowAppliesToModel(w, normalizedModel, provider?.driver),
          )
        ? allPaired[0]!
        : null;
  const overallMatch =
    allPaired.find(
      (item) =>
        baseWindowName(item.baseTitle).toLowerCase() === "overall" &&
        (!normalizedModel ||
          pairedItemWindows(item).every((w) =>
            windowAppliesToModel(w, normalizedModel, provider?.driver),
          )),
    ) ?? null;

  return {
    groups,
    activeQuota,
    primary: activeQuota ?? overallMatch ?? singleApplicable,
    providerName,
  };
}

/**
 * Parse timestamps from T3 Code client projections.
 * Effect Schema DateTimeUtc decodes into `DateTime.Utc` values whose `.toString()` is not ISO.
 */
export function parseProjectionTimestamp(value: unknown): number {
  if (value == null) return Number.NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (DateTime.isDateTime(value)) {
    const ms = DateTime.toEpochMillis(value);
    return Number.isFinite(ms) ? ms : Number.NaN;
  }
  if (typeof value === "object") {
    const record = value as {
      readonly epochMilliseconds?: unknown;
      readonly epochMillis?: unknown;
      readonly getTime?: () => number;
      readonly toJSON?: () => unknown;
    };
    if (typeof record.epochMilliseconds === "number" && Number.isFinite(record.epochMilliseconds)) {
      return record.epochMilliseconds;
    }
    if (typeof record.epochMillis === "number" && Number.isFinite(record.epochMillis)) {
      return record.epochMillis;
    }
    if (typeof record.getTime === "function") {
      const ms = record.getTime();
      return Number.isFinite(ms) ? ms : Number.NaN;
    }
    if (typeof record.toJSON === "function") {
      const jsonVal = record.toJSON();
      if (typeof jsonVal === "string") return Date.parse(jsonVal);
      if (typeof jsonVal === "number" && Number.isFinite(jsonVal)) return jsonVal;
    }
    return Number.NaN;
  }
  if (typeof value === "string") return Date.parse(value);
  return Number.NaN;
}

const RATE_MIN_ACTIVE_MS = 1_000;
const RATE_MIN_CALL_MS = 300;
const RUNNING_TURN_STATUSES = new Set(["running", "pending", "in_progress", "streaming", "queued"]);

const RATE_BLOCKING_ITEM_TYPES = new Set<string>([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "web_search",
  "file_search",
  "subagent",
  "approval_request",
  "user_input_request",
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
  "compaction",
]);

// Only actual model generation items can signal the model resumed while a background tool is still open.
const RATE_MODEL_GENERATION_ITEM_TYPES = new Set<string>([
  "reasoning",
  "assistant_message",
  "proposed_plan",
  "todo_list",
]);

const TOOL_STEP_ITEM_TYPES = new Set<string>([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

export type TelemetryTurnItem = Pick<
  ThreadStructureTurnItem,
  "type" | "providerTurnId" | "startedAt" | "completedAt"
> & {
  readonly streaming?: boolean | undefined;
};

export type TelemetryProviderTurn = Pick<
  OrchestrationV2ProviderTurn,
  | "id"
  | "providerThreadId"
  | "runAttemptId"
  | "status"
  | "startedAt"
  | "completedAt"
  | "tokenUsage"
  | "turnTokenUsage"
  | "promptDropped"
>;

function isRunningTurnStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && RUNNING_TURN_STATUSES.has(status.trim().toLowerCase());
}

function firstGreaterThan(sorted: readonly number[], threshold: number): number | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= threshold) lo = mid + 1;
    else hi = mid;
  }
  return sorted[lo];
}

/**
 * Time inside [startMs, endMs] not blocked by tool execution or waiting on the user.
 * Only actual model generation items truncate a still-open background tool so parallel tool
 * calls never prematurely end each other's blocking window.
 */
export function computeModelActiveMs(
  items: ReadonlyArray<Pick<TelemetryTurnItem, "type" | "startedAt" | "completedAt">>,
  startMs: number,
  endMs: number,
): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  const generationStarts: number[] = [];
  for (const item of items) {
    if (!RATE_MODEL_GENERATION_ITEM_TYPES.has(item.type)) continue;
    const at = parseProjectionTimestamp(item.startedAt);
    if (Number.isFinite(at)) generationStarts.push(at);
  }
  generationStarts.sort((a, b) => a - b);

  const blocked: Array<readonly [number, number]> = [];
  for (const item of items) {
    if (!RATE_BLOCKING_ITEM_TYPES.has(item.type)) continue;
    const from = parseProjectionTimestamp(item.startedAt);
    if (!Number.isFinite(from)) continue;
    let to = parseProjectionTimestamp(item.completedAt);
    if (!Number.isFinite(to)) to = endMs;
    const nextGeneration = firstGreaterThan(generationStarts, from + 500);
    if (nextGeneration !== undefined && nextGeneration < to) to = nextGeneration;
    const a = Math.max(from, startMs);
    const b = Math.min(to, endMs);
    if (b > a) blocked.push([a, b]);
  }
  blocked.sort((a, b) => a[0] - b[0]);

  let totalBlocked = 0;
  let covered = startMs;
  for (const [a, b] of blocked) {
    if (b <= covered) continue;
    totalBlocked += b - Math.max(a, covered);
    covered = b;
  }
  return endMs - startMs - totalBlocked;
}

/**
 * Output tok/s of one finished provider turn, or null when reported usage cannot support it.
 * `TurnTokenUsage` is already scoped to `main_agent` (`otherUsage` is stored separately).
 */
export function computeTurnOutputRate(
  turn: TelemetryProviderTurn | null | undefined,
  turnItems: ReadonlyArray<TelemetryTurnItem> | null | undefined,
): number | null {
  if (!turn?.id || !Array.isArray(turnItems)) return null;
  const items = turnItems.filter((item) => item.providerTurnId === turn.id);
  if (items.length === 0) return null;
  const usage = turn.turnTokenUsage;
  if (
    usage?.usageStatus !== "complete" ||
    usage.hasSubagents ||
    usage.localCommand === true ||
    !Number.isFinite(usage.outputTokens)
  ) {
    return null;
  }
  const tokens = usage.outputTokens;
  const ms = computeModelActiveMs(
    items,
    parseProjectionTimestamp(turn.startedAt),
    parseProjectionTimestamp(turn.completedAt),
  );
  return tokens > 0 && ms >= RATE_MIN_ACTIVE_MS ? (tokens * 1_000) / ms : null;
}

export interface LiveTurnOutputSnapshot {
  readonly turn: TelemetryProviderTurn;
  readonly turnKey: string;
  readonly items: readonly TelemetryTurnItem[];
}

export interface LiveSpeedOutput {
  readonly value: number;
  readonly active: boolean;
  readonly idle: boolean;
}

export interface SpeedTrackerState {
  turnKey: string | null;
  completedTokens: number;
  completedMs: number;
  callStartAt: number | null;
  callLastAt: number | null;
  callInputKey: string | null;
  callOutputTokens: number;
  callActiveMs: number;
  lastSignature: string | null;
}

export function createSpeedTracker(): SpeedTrackerState {
  return {
    turnKey: null,
    completedTokens: 0,
    completedMs: 0,
    callStartAt: null,
    callLastAt: null,
    callInputKey: null,
    callOutputTokens: 0,
    callActiveMs: 0,
    lastSignature: null,
  };
}

function sameLiveSpeedOutput(a: LiveSpeedOutput | null, b: LiveSpeedOutput | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.idle === b.idle &&
    a.active === b.active &&
    Math.round(a.value * 10) === Math.round(b.value * 10)
  );
}

export function collectLiveTurnOutput(
  providerTurns: ReadonlyArray<TelemetryProviderTurn> | null | undefined,
  activeProviderThreadId: string | null | undefined,
  turnItems: ReadonlyArray<TelemetryTurnItem> | null | undefined,
): LiveTurnOutputSnapshot | null {
  if (!Array.isArray(providerTurns) || providerTurns.length === 0) return null;
  const isRunning = (turn: TelemetryProviderTurn) =>
    turn.promptDropped !== true && isRunningTurnStatus(turn.status);
  // When an active provider thread is known, never fall back to a stale turn from another provider.
  const turn =
    activeProviderThreadId != null
      ? providerTurns.findLast(
          (item) => isRunning(item) && item.providerThreadId === activeProviderThreadId,
        )
      : providerTurns.findLast(isRunning);
  if (!turn?.id) return null;
  const items = Array.isArray(turnItems)
    ? turnItems.filter((item) => item.providerTurnId === turn.id)
    : [];
  return { turn, turnKey: turn.id, items };
}

/**
 * Accumulates output tok/s across model calls of the active turn.
 * Handles both per-message cumulative updates (Claude `message_delta`, where input/cache stays
 * identical and outputTokens grows monotonically within one call) and per-call reports (Codex).
 */
export function updateSpeedTracker(
  tracker: SpeedTrackerState,
  snapshot: LiveTurnOutputSnapshot | null,
): LiveSpeedOutput | null {
  if (!snapshot) {
    Object.assign(tracker, createSpeedTracker());
    return null;
  }
  const { turn, turnKey, items } = snapshot;
  if (tracker.turnKey !== turnKey) {
    Object.assign(tracker, createSpeedTracker(), { turnKey });
  }
  const usage = turn.tokenUsage;
  const at = parseProjectionTimestamp(usage?.updatedAt);
  const startMs = parseProjectionTimestamp(turn.startedAt);
  if (
    usage !== undefined &&
    typeof usage.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens) &&
    Number.isFinite(at) &&
    Number.isFinite(startMs) &&
    at >= startMs
  ) {
    const signature = [
      usage.inputTokens,
      usage.cachedInputTokens,
      usage.outputTokens,
      usage.reasoningOutputTokens,
    ].join("|");
    if (signature !== tracker.lastSignature) {
      tracker.lastSignature = signature;
      // A zero-output message_start carries no generated tokens; keep the original start boundary so
      // first-token latency remains included in the denominator.
      if (usage.outputTokens > 0) {
        const inputKey = `${usage.inputTokens ?? ""}|${usage.cachedInputTokens ?? ""}`;
        const toolCompletedSincePrev =
          tracker.callLastAt !== null &&
          items.some((item) => {
            if (!RATE_BLOCKING_ITEM_TYPES.has(item.type)) return false;
            const doneAt = parseProjectionTimestamp(item.completedAt);
            return Number.isFinite(doneAt) && doneAt >= tracker.callLastAt! && doneAt <= at;
          });
        const sameCumulativeCall =
          tracker.callStartAt !== null &&
          tracker.callInputKey === inputKey &&
          usage.outputTokens > tracker.callOutputTokens &&
          !toolCompletedSincePrev;

        if (sameCumulativeCall) {
          tracker.callOutputTokens = usage.outputTokens;
          tracker.callActiveMs = computeModelActiveMs(items, tracker.callStartAt!, at);
          tracker.callLastAt = at;
        } else {
          if (tracker.callOutputTokens > 0 && tracker.callActiveMs >= RATE_MIN_CALL_MS) {
            tracker.completedTokens += tracker.callOutputTokens;
            tracker.completedMs += tracker.callActiveMs;
          }
          const hadEarlierTool =
            tracker.callLastAt === null &&
            items.some(
              (item) =>
                RATE_BLOCKING_ITEM_TYPES.has(item.type) &&
                parseProjectionTimestamp(item.completedAt) < at,
            );
          const from = tracker.callLastAt ?? (hadEarlierTool ? null : startMs);
          if (from !== null) {
            const ms = computeModelActiveMs(items, from, at);
            tracker.callStartAt = from;
            tracker.callLastAt = at;
            tracker.callInputKey = inputKey;
            tracker.callOutputTokens = usage.outputTokens;
            tracker.callActiveMs = ms;
          } else {
            // Subscribed mid-turn after a tool already finished: set baseline only.
            tracker.callStartAt = null;
            tracker.callLastAt = at;
            tracker.callInputKey = null;
            tracker.callOutputTokens = 0;
            tracker.callActiveMs = 0;
          }
        }
      }
    }
  }

  const currentValid = tracker.callOutputTokens > 0 && tracker.callActiveMs >= RATE_MIN_CALL_MS;
  const totalTokens = tracker.completedTokens + (currentValid ? tracker.callOutputTokens : 0);
  const totalMs = tracker.completedMs + (currentValid ? tracker.callActiveMs : 0);
  if (totalTokens <= 0 || totalMs < RATE_MIN_ACTIVE_MS) return null;
  const streaming = items.some(
    (item) =>
      (item.type === "assistant_message" || item.type === "reasoning") && item.streaming === true,
  );
  return { value: (totalTokens * 1_000) / totalMs, active: streaming, idle: !streaming };
}

const LIVE_SPEED_INTERVAL_MS = 1_000;

export interface LiveSpeedProjectionInput {
  readonly providerTurns: ReadonlyArray<TelemetryProviderTurn>;
  readonly turnItems: ReadonlyArray<TelemetryTurnItem>;
  readonly activeProviderThreadId: string | null | undefined;
}

export interface LiveOutputSpeedStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => LiveSpeedOutput | null;
}

/**
 * Throttled external store for live streaming tok/s. Intended for `useSyncExternalStore` over
 * `quietThreadAtom` so streaming text deltas never trigger full turn-item scans or chat renders.
 */
export function createLiveOutputSpeedStore(
  subscribeProjection: (
    onProjection: (projection: LiveSpeedProjectionInput | null) => void,
  ) => () => void,
  options?: { readonly now?: () => number; readonly intervalMs?: number },
): LiveOutputSpeedStore {
  const now = options?.now ?? Date.now;
  const intervalMs = options?.intervalMs ?? LIVE_SPEED_INTERVAL_MS;
  const listeners = new Set<() => void>();
  let tracker = createSpeedTracker();
  let lastSnapshot: LiveTurnOutputSnapshot | null = null;
  let current: LiveSpeedOutput | null = null;
  let lastEmitAt = 0;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribeSource: (() => void) | null = null;

  const clearThrottleTimer = () => {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const commit = (next: LiveSpeedOutput | null, nowMs: number) => {
    if (next === null) {
      clearThrottleTimer();
      if (current === null) return;
      current = null;
      lastEmitAt = nowMs;
      notify();
      return;
    }
    if (!sameLiveSpeedOutput(current, next)) {
      current = next;
      lastEmitAt = nowMs;
      notify();
    }
  };

  const handleProjection = (projection: LiveSpeedProjectionInput | null) => {
    const snapshot = projection
      ? collectLiveTurnOutput(
          projection.providerTurns,
          projection.activeProviderThreadId,
          projection.turnItems,
        )
      : null;
    lastSnapshot = snapshot;
    const nowMs = now();
    const next = updateSpeedTracker(tracker, snapshot);
    if (next === null) {
      commit(null, nowMs);
      return;
    }
    const transition = current === null || current.idle !== next.idle;
    const elapsed = nowMs - lastEmitAt;
    if (transition || elapsed >= intervalMs) {
      clearThrottleTimer();
      commit(next, nowMs);
    } else if (throttleTimer === null) {
      const waitMs = Math.max(50, intervalMs - elapsed);
      // oxlint-disable-next-line effecttsgo/global-timers -- External store throttle outside an Effect runtime.
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (listeners.size === 0) return;
        const latest = updateSpeedTracker(tracker, lastSnapshot);
        commit(latest, now());
      }, waitMs);
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        tracker = createSpeedTracker();
        lastSnapshot = null;
        current = null;
        lastEmitAt = 0;
        unsubscribeSource = subscribeProjection(handleProjection);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearThrottleTimer();
          unsubscribeSource?.();
          unsubscribeSource = null;
          tracker = createSpeedTracker();
          lastSnapshot = null;
          current = null;
        }
      };
    },
    getSnapshot() {
      return current;
    },
  };
}

/**
 * Shared registry of per-thread live speed stores. Pure during render: entries are created
 * exclusively inside `subscribe` and removed on last unsubscribe with object-identity guards.
 */
export function createScopedLiveOutputSpeedRegistry(
  subscribeThread: (
    ref: ScopedThreadRef,
    onProjection: (projection: LiveSpeedProjectionInput | null) => void,
  ) => () => void,
) {
  const active = new Map<string, { readonly store: LiveOutputSpeedStore; refs: number }>();

  return {
    subscribe(ref: ScopedThreadRef | null, listener: () => void): () => void {
      if (!ref) return () => {};
      const key = scopedThreadKey(ref);
      let entry = active.get(key);
      if (!entry) {
        entry = {
          store: createLiveOutputSpeedStore((onProjection) => subscribeThread(ref, onProjection)),
          refs: 0,
        };
        active.set(key, entry);
      }
      entry.refs += 1;
      const ownedEntry = entry;
      const unsubscribe = ownedEntry.store.subscribe(listener);
      return () => {
        unsubscribe();
        ownedEntry.refs -= 1;
        if (ownedEntry.refs <= 0 && active.get(key) === ownedEntry) {
          active.delete(key);
        }
      };
    },
    getSnapshot(ref: ScopedThreadRef | null): LiveSpeedOutput | null {
      if (!ref) return null;
      return active.get(scopedThreadKey(ref))?.store.getSnapshot() ?? null;
    },
  };
}

export function computeLastTurnOutputRate(
  providerTurns: ReadonlyArray<TelemetryProviderTurn> | null | undefined,
  activeProviderThreadId: string | null | undefined,
  turnItems: ReadonlyArray<TelemetryTurnItem> | null | undefined,
): number | null {
  if (!Array.isArray(providerTurns)) return null;
  let latest: TelemetryProviderTurn | null = null;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const turn of providerTurns) {
    if (
      turn.promptDropped === true ||
      isRunningTurnStatus(turn.status) ||
      (activeProviderThreadId &&
        turn.providerThreadId &&
        turn.providerThreadId !== activeProviderThreadId)
    ) {
      continue;
    }
    const end = parseProjectionTimestamp(turn.completedAt);
    if (Number.isFinite(end) && end > latestAt) {
      latest = turn;
      latestAt = end;
    }
  }
  return latest ? computeTurnOutputRate(latest, turnItems) : null;
}

export interface AggregatedThreadTurnStats {
  readonly completedTurns: number;
  readonly ioTurns: number;
  readonly cacheTurns: number;
  readonly ioPartial: boolean;
  readonly cachePartial: boolean;
  readonly totalTokens: number | null;
  readonly cacheInput: number | null;
  readonly cacheRead: number | null;
}

export function aggregateThreadTurnStats(
  providerTurns: ReadonlyArray<TelemetryProviderTurn> | null | undefined,
  activeProviderThreadId: string | null | undefined,
): AggregatedThreadTurnStats | null {
  if (!Array.isArray(providerTurns)) return null;
  let completedTurns = 0;
  let ioInput = 0;
  let ioOutput = 0;
  let ioTurns = 0;
  let cacheInput = 0;
  let cacheRead = 0;
  let cacheTurns = 0;
  for (const turn of providerTurns) {
    if (
      activeProviderThreadId &&
      turn.providerThreadId &&
      turn.providerThreadId !== activeProviderThreadId
    ) {
      continue;
    }
    if (turn.promptDropped === true) continue;
    const status = typeof turn.status === "string" ? turn.status.toLowerCase() : "";
    if (status && status !== "completed") continue;
    completedTurns += 1;
    const tu = turn.turnTokenUsage;
    if (!tu || tu.usageStatus !== "complete" || tu.localCommand === true) {
      continue;
    }
    const hasIn =
      typeof tu.inputTokens === "number" && Number.isFinite(tu.inputTokens) && tu.inputTokens >= 0;
    const hasOut =
      typeof tu.outputTokens === "number" &&
      Number.isFinite(tu.outputTokens) &&
      tu.outputTokens >= 0;
    const hasCached =
      typeof tu.cachedInputTokens === "number" &&
      Number.isFinite(tu.cachedInputTokens) &&
      tu.cachedInputTokens >= 0;
    if (hasIn && hasOut) {
      ioInput += tu.inputTokens;
      ioOutput += tu.outputTokens;
      ioTurns += 1;
    }
    if (hasIn && hasCached) {
      cacheInput += tu.inputTokens;
      cacheRead += tu.cachedInputTokens!;
      cacheTurns += 1;
    }
  }
  return {
    completedTurns,
    ioTurns,
    cacheTurns,
    ioPartial: ioTurns > 0 && ioTurns < completedTurns,
    cachePartial: cacheTurns > 0 && cacheTurns < completedTurns,
    totalTokens: ioTurns > 0 ? ioInput + ioOutput : null,
    cacheInput: cacheTurns > 0 ? cacheInput : null,
    cacheRead: cacheTurns > 0 ? cacheRead : null,
  };
}

export function countToolSteps(
  turnItems: ReadonlyArray<Pick<TelemetryTurnItem, "type">> | null | undefined,
  reportedToolUses?: number | null | undefined,
): number | null {
  if (typeof reportedToolUses === "number" && Number.isFinite(reportedToolUses)) {
    return reportedToolUses;
  }
  if (!Array.isArray(turnItems)) return null;
  let count = 0;
  for (const item of turnItems) {
    if (TOOL_STEP_ITEM_TYPES.has(item.type)) count += 1;
  }
  return count;
}

function computeCacheHitRate(
  cached: number | null | undefined,
  total: number | null | undefined,
): number | null {
  if (
    typeof cached !== "number" ||
    typeof total !== "number" ||
    !Number.isFinite(cached) ||
    !Number.isFinite(total) ||
    total <= 0 ||
    cached < 0
  ) {
    return null;
  }
  return Math.max(0, Math.min(100, (cached / total) * 100));
}

export function formatCacheHitRate(
  cached: number | null | undefined,
  total: number | null | undefined,
): string | null {
  const pct = computeCacheHitRate(cached, total);
  return pct === null ? null : `${pct.toFixed(1)}%`;
}

export function formatPercentCompact(pct: number | null | undefined): string | null {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return null;
  const clamped = Math.max(0, Math.min(100, pct));
  return `${clamped > 0 && clamped < 10 ? clamped.toFixed(1) : Math.round(clamped)}%`;
}

export function formatOutputSpeedText(
  rate: number | null | undefined,
  locale: string | undefined,
  isLive = false,
): string | null {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return null;
  if (isLive) {
    const rounded = rate >= 10 ? Math.round(rate) : Number(rate.toFixed(1));
    return `≈${rounded.toLocaleString(locale)}`;
  }
  return `≈${rate.toLocaleString(locale, { maximumSignificantDigits: 3 })}`;
}

export function formatCostAmount(
  cost:
    | { readonly amount: number; readonly currency?: string | null | undefined }
    | null
    | undefined,
): string | null {
  if (
    !cost ||
    typeof cost.amount !== "number" ||
    !Number.isFinite(cost.amount) ||
    cost.amount <= 0
  ) {
    return null;
  }
  const symbol = !cost.currency || cost.currency === "USD" ? "$" : `${cost.currency} `;
  const formatted = cost.amount < 1 ? cost.amount.toFixed(3) : cost.amount.toFixed(2);
  return `${symbol}${formatted}`;
}

/**
 * Splits a positive millisecond duration into display parts without `1m 60s` rounding overflow.
 */
export type TelemetryDurationParts =
  | { readonly kind: "ms"; readonly ms: number }
  | { readonly kind: "seconds"; readonly text: string }
  | { readonly kind: "minutes"; readonly minutes: number; readonly seconds: number };

export function splitTelemetryDuration(
  ms: number | null | undefined,
): TelemetryDurationParts | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1_000) return { kind: "ms", ms: Math.round(ms) };
  const exactSec = ms / 1_000;
  if (exactSec < 59.5) {
    return {
      kind: "seconds",
      text: exactSec < 10 ? exactSec.toFixed(1) : String(Math.round(exactSec)),
    };
  }
  const totalSec = Math.round(exactSec);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return { kind: "minutes", minutes, seconds };
}

export function deriveThreadContextWindow(
  projection: Pick<
    ThreadStructure,
    | "thread"
    | "contextTransfers"
    | "providerThreads"
    | "providerTurns"
    | "runs"
    | "attempts"
    | "visibleTurnItems"
  > | null,
): ContextWindowSnapshot | null {
  if (!projection) return null;
  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection),
    projection,
    providerThread,
  );
  return deriveLatestContextWindowSnapshot(projection.visibleTurnItems, liveUsage, providerThread);
}

function extractLastRunDurationMs(
  runs:
    | ReadonlyArray<
        Pick<
          OrchestrationV2ThreadProjection["runs"][number],
          "startedAt" | "completedAt" | "status"
        >
      >
    | null
    | undefined,
): number | null {
  const lastRun = runs?.findLast((run) => run.status !== "rolled_back");
  if (!lastRun) return null;
  const start = parseProjectionTimestamp(lastRun.startedAt);
  const end = parseProjectionTimestamp(lastRun.completedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : null;
}

export interface DerivedThreadTelemetryStats {
  readonly turnCount: number | null;
  readonly toolCount: number | null;
  readonly messageCount: number | null;
  readonly totalTokens: number | null;
  readonly totalTokensPartial: boolean;
  readonly ioTurns: number;
  readonly completedTurns: number;
  readonly avgCacheHit: string | null;
  readonly avgCachePartial: boolean;
  readonly cacheTurns: number;
  readonly lastCacheHit: string | null;
  readonly costText: string | null;
  readonly duration: TelemetryDurationParts | null;
  readonly lastTurnRate: number | null;
  readonly maxTokens: number | null;
  readonly usedPercentage: number | null;
  readonly remainingTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly thresholdPercent: number | null;
  readonly tokensToCompact: number | null;
}

/**
 * Shared thread telemetry stats derivation across Web, Mobile, and Mobile-Nitro.
 * Always filters out rolled-back runs and prefers complete turn aggregates over single-call usage.
 */
export function deriveThreadTelemetryStats(input: {
  readonly projection: ThreadStructure | null;
  readonly usage: ContextWindowSnapshot | null;
}): DerivedThreadTelemetryStats {
  const { projection, usage } = input;
  const keptTurns = projection ? keptProviderTurns(projection) : null;
  const activeProviderThreadId = projection?.thread.activeProviderThreadId ?? null;
  const turnItems = projection?.turnItems ?? null;
  const keptRuns = projection
    ? projection.runs.filter((run) => run.status !== "rolled_back")
    : null;
  const messages = projection?.messages ?? null;

  const turnAgg = aggregateThreadTurnStats(keptTurns, activeProviderThreadId);
  const hasTopCache =
    usage != null &&
    typeof usage.cachedInputTokens === "number" &&
    typeof usage.inputTokens === "number" &&
    Number.isFinite(usage.cachedInputTokens) &&
    Number.isFinite(usage.inputTokens);
  const hasTurnCache =
    turnAgg !== null && turnAgg.cacheInput !== null && turnAgg.cacheRead !== null;
  // Always prefer aggregated complete turn stats (even for 1 completed turn) over last-call usage.
  const useTurnCache = hasTurnCache;
  const avgCacheHit = formatCacheHitRate(
    useTurnCache ? turnAgg.cacheRead : hasTopCache ? usage.cachedInputTokens : null,
    useTurnCache ? turnAgg.cacheInput : hasTopCache ? usage.inputTokens : null,
  );
  const lastCacheHit = formatCacheHitRate(usage?.lastCachedInputTokens, usage?.lastInputTokens);

  const hasProviderTotalProcessed =
    usage?.totalProcessedTokens != null &&
    Number.isFinite(usage.totalProcessedTokens) &&
    usage.totalProcessedTokens > 0 &&
    // Compaction snapshots place `beforeTokenCount` in `totalProcessedTokens` with null I/O.
    (usage.inputTokens !== null || usage.outputTokens !== null);
  const hasTurnTotal = turnAgg !== null && turnAgg.totalTokens !== null;
  const totalTokens = hasTurnTotal
    ? turnAgg.totalTokens
    : hasProviderTotalProcessed
      ? usage.totalProcessedTokens
      : usage?.inputTokens != null && usage?.outputTokens != null
        ? usage.inputTokens + usage.outputTokens
        : null;

  const maxTokens = usage?.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const usedPercentage =
    maxTokens !== null && usage?.usedPercentage != null && Number.isFinite(usage.usedPercentage)
      ? Math.max(0, Math.min(100, usage.usedPercentage))
      : null;
  const autoCompactThreshold =
    usage?.autoCompactThreshold != null && usage.autoCompactThreshold > 0
      ? usage.autoCompactThreshold
      : null;
  const thresholdPercent =
    maxTokens !== null && autoCompactThreshold !== null && autoCompactThreshold < maxTokens
      ? (autoCompactThreshold / maxTokens) * 100
      : null;
  const remainingTokens =
    maxTokens !== null && usage && Number.isFinite(usage.usedTokens)
      ? Math.max(0, maxTokens - usage.usedTokens)
      : null;
  const tokensToCompact =
    autoCompactThreshold !== null && usage && Number.isFinite(usage.usedTokens)
      ? Math.max(0, autoCompactThreshold - usage.usedTokens)
      : null;

  const durationMs = usage?.durationMs ?? extractLastRunDurationMs(keptRuns);

  return {
    turnCount: keptRuns ? keptRuns.length : null,
    toolCount: countToolSteps(turnItems, usage?.toolUses),
    messageCount: messages ? messages.length : null,
    totalTokens,
    totalTokensPartial: hasTurnTotal && turnAgg.ioPartial,
    ioTurns: turnAgg?.ioTurns ?? 0,
    completedTurns: turnAgg?.completedTurns ?? 0,
    avgCacheHit,
    avgCachePartial: useTurnCache && (turnAgg?.cachePartial ?? false),
    cacheTurns: turnAgg?.cacheTurns ?? 0,
    lastCacheHit,
    costText: formatCostAmount(usage?.cost),
    duration: splitTelemetryDuration(durationMs),
    lastTurnRate: computeLastTurnOutputRate(keptTurns, activeProviderThreadId, turnItems),
    maxTokens,
    usedPercentage,
    remainingTokens,
    autoCompactThreshold,
    thresholdPercent,
    tokensToCompact,
  };
}

const compactNumberFormats = new Map<string, Intl.NumberFormat>();

function formatCompactNumber(value: number, locale: string | undefined): string {
  const key = locale ?? "";
  let fmt = compactNumberFormats.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: false });
    compactNumberFormats.set(key, fmt);
  }
  return fmt.format(value);
}

export function formatCompactTokens(
  value: number | null | undefined,
  locale: string | undefined,
): string {
  if (value == null || !Number.isFinite(value)) return formatCompactNumber(0, locale);
  if (value < 1_000) return formatCompactNumber(Math.round(value), locale);
  if (value < 10_000) return `${formatCompactNumber(Math.round(value / 100) / 10, locale)}k`;
  if (value < 999_500) return `${formatCompactNumber(Math.round(value / 1_000), locale)}k`;
  return `${formatCompactNumber(Math.round(value / 100_000) / 10, locale)}m`;
}
