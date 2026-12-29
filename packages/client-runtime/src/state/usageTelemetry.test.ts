import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  aggregateThreadTurnStats,
  classifyUsageWindow,
  collectLiveTurnOutput,
  computeLastTurnOutputRate,
  computeModelActiveMs,
  computeTurnOutputRate,
  countToolSteps,
  createLiveOutputSpeedStore,
  createScopedLiveOutputSpeedRegistry,
  createSpeedTracker,
  deriveThreadTelemetryStats,
  formatCacheHitRate,
  formatCostAmount,
  formatOutputSpeedText,
  formatPercentCompact,
  pairUsageWindows,
  parseProjectionTimestamp,
  resolveComposerQuotaSummary,
  selectPrimaryQuotaForModel,
  splitTelemetryDuration,
  updateSpeedTracker,
  windowShortTag,
  type TelemetryProviderTurn,
  type TelemetryTurnItem,
  type UsageWindowLike,
} from "./usageTelemetry.ts";

function makeWindow(
  overrides: Partial<UsageWindowLike> & { id: string; label: string },
): UsageWindowLike {
  return {
    kind: "other",
    usedPercent: 25,
    ...overrides,
  };
}

describe("usage window pairing, account isolation, and model scoping", () => {
  it("pairs 5h and 7d windows while keeping a 3rd monthly window single in the same pool", () => {
    const windows = [
      makeWindow({
        id: "go_session",
        kind: "session",
        label: "Go session",
        windowDurationMins: 300,
        usedPercent: 15,
      }),
      makeWindow({
        id: "go_weekly",
        kind: "weekly",
        label: "Go weekly",
        windowDurationMins: 10080,
        usedPercent: 40,
      }),
      makeWindow({
        id: "go_monthly",
        kind: "monthly",
        label: "Go monthly",
        windowDurationMins: 43200,
        usedPercent: 10,
      }),
    ];

    const paired = pairUsageWindows(windows);
    expect(paired).toHaveLength(2);
    expect(paired[0]).toMatchObject({
      kind: "dual",
      key: "go_session:go_weekly",
      baseTitle: "Go",
    });
    expect(paired[1]).toMatchObject({
      kind: "single",
      key: "go_monthly",
    });
  });

  it("enforces modelIds, empty modelIds, providerIds, and OpenCode go_ prefixes", () => {
    const windows = [
      makeWindow({
        id: "empty-models",
        kind: "session",
        label: "Empty 5h",
        windowDurationMins: 300,
        modelIds: [],
      }),
      makeWindow({
        id: "other-provider",
        kind: "session",
        label: "Other 5h",
        windowDurationMins: 300,
        providerIds: ["other"],
      }),
      makeWindow({
        id: "go_session",
        kind: "session",
        label: "Go 5h",
        windowDurationMins: 300,
      }),
      makeWindow({
        id: "go_weekly",
        kind: "weekly",
        label: "Go 7d",
        windowDurationMins: 10080,
      }),
    ];

    expect(
      selectPrimaryQuotaForModel(
        windows,
        "anthropic/claude-sonnet-4",
        ProviderDriverKind.make("opencode"),
      ),
    ).toBeNull();
    const matched = selectPrimaryQuotaForModel(
      windows,
      "opencode-go/kimi",
      ProviderDriverKind.make("opencode"),
    );
    expect(matched?.kind).toBe("dual");
    if (matched?.kind === "dual") {
      expect(matched.shortWindow.id).toBe("go_session");
      expect(matched.longWindow.id).toBe("go_weekly");
    }
  });

  it("keeps distinct HTTP quota accounts separate and never merges Alice Session with Bob Weekly", () => {
    const instanceId = ProviderInstanceId.make("codex-1");
    const providers = [
      {
        instanceId,
        driver: "codex",
        displayName: "Work Codex",
        enabled: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [],
        slashCommands: [],
        skills: [],
        supportedRuntimeModes: [],
        checkedAt: "2026-06-01T12:00:00.000Z",
      },
    ] as unknown as readonly ServerProvider[];
    const sources = [
      {
        id: "http-1",
        kind: "http",
        label: "Billing",
        checkedAt: "2026-06-01T12:00:00.000Z",
        accounts: [],
        quotaAccounts: [
          {
            id: "alice",
            label: "Alice",
            providerInstanceId: instanceId,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 20,
              },
            ],
          },
          {
            id: "bob",
            label: "Bob",
            providerInstanceId: instanceId,
            windows: [
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 40,
              },
            ],
          },
        ],
      },
    ] as unknown as UsageLimitSourceSnapshots;

    const summary = resolveComposerQuotaSummary({
      providerInstanceId: instanceId,
      activeModel: "gpt-5-codex",
      providers,
      sources,
      now: Date.parse("2026-06-01T12:00:00.000Z"),
    });
    expect(summary.groups).toHaveLength(2);
    expect(summary.groups[0]?.accountLabel).toBe("Alice");
    expect(summary.groups[0]?.paired[0]?.kind).toBe("single");
    expect(summary.groups[1]?.accountLabel).toBe("Bob");
    expect(summary.groups[1]?.paired[0]?.kind).toBe("single");
  });

  it("extracts short tags and classifies duration windows", () => {
    const fiveHour = makeWindow({
      id: "five_hour",
      kind: "session",
      label: "5-hour",
      windowDurationMins: 300,
    });
    const weekly = makeWindow({ id: "seven_day", kind: "weekly", label: "Weekly" });
    expect(classifyUsageWindow(fiveHour)).toBe("short");
    expect(windowShortTag(fiveHour)).toEqual({ kind: "literal", text: "5h" });
    expect(classifyUsageWindow(weekly)).toBe("long");
    expect(windowShortTag(weekly)).toEqual({ kind: "literal", text: "7d" });
  });
});

describe("streaming and finished-turn output speed", () => {
  it("parses Effect DateTime.Utc timestamps", () => {
    const utc = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
    expect(parseProjectionTimestamp(utc)).toBe(Date.parse("2026-06-01T12:00:00.000Z"));
  });

  it("subtracts overlapping parallel tool intervals without letting one tool truncate another", () => {
    const start = 0;
    const end = 10_000;
    const parallelTools: Array<Pick<TelemetryTurnItem, "type" | "startedAt" | "completedAt">> = [
      { type: "command_execution", startedAt: 1_000 as never, completedAt: 9_000 as never },
      { type: "file_search", startedAt: 2_000 as never, completedAt: 3_000 as never },
    ];
    // Parallel tool B must NOT truncate tool A: blocked union is [1s, 9s] = 8s -> 2s model time.
    expect(computeModelActiveMs(parallelTools, start, end)).toBe(2_000);

    // An actual assistant_message starting at 5s DOES truncate background command A to [1s, 5s].
    const withModelOutput: Array<Pick<TelemetryTurnItem, "type" | "startedAt" | "completedAt">> = [
      ...parallelTools,
      { type: "assistant_message", startedAt: 5_000 as never, completedAt: 10_000 as never },
    ];
    expect(computeModelActiveMs(withModelOutput, start, end)).toBe(6_000);
  });

  it("computes finished turn output rate using main_agent outputTokens without double-subtracting otherUsage", () => {
    const startedAt = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
    const completedAt = DateTime.makeUnsafe("2026-06-01T12:00:10.000Z");
    const turn = {
      id: "turn-1",
      providerThreadId: "pt-1",
      runAttemptId: null,
      status: "completed",
      startedAt,
      completedAt,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 1_000,
        outputTokens: 500,
        otherUsage: { inputTokens: 300, outputTokens: 200 },
      },
    } as unknown as TelemetryProviderTurn;
    const items = [
      {
        type: "assistant_message",
        providerTurnId: "turn-1",
        startedAt,
        completedAt,
      },
    ] as unknown as TelemetryTurnItem[];

    expect(computeTurnOutputRate(turn, items)).toBe(50);
    expect(computeLastTurnOutputRate([turn], "pt-1", items)).toBe(50);

    const localCmdTurn = {
      ...turn,
      turnTokenUsage: { ...turn.turnTokenUsage!, localCommand: true },
    } as unknown as TelemetryProviderTurn;
    expect(computeTurnOutputRate(localCmdTurn, items)).toBeNull();
  });

  it("tracks Claude cumulative message_delta without double-counting and preserves first-token latency", () => {
    const tracker = createSpeedTracker();
    const start = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
    const items = [
      {
        type: "assistant_message",
        providerTurnId: "turn-claude",
        startedAt: start,
        completedAt: null,
        streaming: true,
      },
    ] as unknown as TelemetryTurnItem[];
    const makeTurn = (outputTokens: number, updatedAt: string) =>
      ({
        id: "turn-claude",
        providerThreadId: "pt-1",
        runAttemptId: null,
        status: "running",
        startedAt: start,
        completedAt: null,
        tokenUsage: {
          usedTokens: 1_500,
          inputTokens: 1_000,
          cachedInputTokens: 500,
          outputTokens,
          updatedAt,
        },
      }) as unknown as TelemetryProviderTurn;

    // t=1s: message_start with 0 output keeps turn start boundary.
    expect(
      updateSpeedTracker(
        tracker,
        collectLiveTurnOutput([makeTurn(0, "2026-06-01T12:00:01.000Z")], "pt-1", items),
      ),
    ).toBeNull();

    // t=2s: cumulative 100 output -> 100 / 2s = 50 tok/s.
    expect(
      updateSpeedTracker(
        tracker,
        collectLiveTurnOutput([makeTurn(100, "2026-06-01T12:00:02.000Z")], "pt-1", items),
      ),
    ).toEqual({ value: 50, active: true, idle: false });

    // t=3s: cumulative 200 output in same call -> 200 / 3s ≈ 66.7 tok/s (NOT 300 / 2s = 150!).
    const out3 = updateSpeedTracker(
      tracker,
      collectLiveTurnOutput([makeTurn(200, "2026-06-01T12:00:03.000Z")], "pt-1", items),
    );
    expect(out3?.active).toBe(true);
    expect(out3?.value).toBeCloseTo(200 / 3, 5);
  });

  it("accumulates separate Codex calls across a tool pause and does not cross-fallback provider threads", () => {
    const tracker = createSpeedTracker();
    const start = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

    const turn1 = {
      id: "turn-live",
      providerThreadId: "pt-1",
      runAttemptId: null,
      status: "running",
      startedAt: start,
      completedAt: null,
      tokenUsage: {
        usedTokens: 1200,
        inputTokens: 1000,
        outputTokens: 100,
        updatedAt: "2026-06-01T12:00:02.000Z",
      },
    } as unknown as TelemetryProviderTurn;
    const itemsStreaming = [
      {
        type: "assistant_message",
        providerTurnId: "turn-live",
        startedAt: start,
        completedAt: null,
        streaming: true,
      },
    ] as unknown as TelemetryTurnItem[];

    // Never fall back to pt-1 when activeProviderThreadId is pt-2.
    expect(collectLiveTurnOutput([turn1], "pt-2", itemsStreaming)).toBeNull();

    const out1 = updateSpeedTracker(
      tracker,
      collectLiveTurnOutput([turn1], "pt-1", itemsStreaming),
    );
    expect(out1).toEqual({ value: 50, active: true, idle: false });

    const turn2 = {
      ...turn1,
      tokenUsage: {
        usedTokens: 1400,
        inputTokens: 1200,
        outputTokens: 200,
        updatedAt: "2026-06-01T12:00:05.000Z",
      },
    } as unknown as TelemetryProviderTurn;
    const itemsToolPause = [
      {
        type: "command_execution",
        providerTurnId: "turn-live",
        startedAt: DateTime.makeUnsafe("2026-06-01T12:00:02.500Z"),
        completedAt: DateTime.makeUnsafe("2026-06-01T12:00:03.500Z"),
      },
    ] as unknown as TelemetryTurnItem[];
    const out2 = updateSpeedTracker(
      tracker,
      collectLiveTurnOutput([turn2], "pt-1", itemsToolPause),
    );
    expect(out2).toEqual({ value: 75, active: false, idle: true });
  });

  it("throttles rapid live speed notifications to 1s and cleans up scoped registry safely", () => {
    vi.useFakeTimers();
    try {
      let push:
        | ((
            projection: {
              readonly providerTurns: ReadonlyArray<TelemetryProviderTurn>;
              readonly turnItems: ReadonlyArray<TelemetryTurnItem>;
              readonly activeProviderThreadId: string | null;
            } | null,
          ) => void)
        | null = null;
      let clock = 10_000;
      const store = createLiveOutputSpeedStore(
        (onProjection) => {
          push = onProjection;
          return () => {};
        },
        { now: () => clock, intervalMs: 1_000 },
      );

      const seen: Array<number | null> = [];
      const unsubscribe = store.subscribe(() => {
        seen.push(store.getSnapshot()?.value ?? null);
      });

      const start = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
      const items = [
        {
          type: "assistant_message",
          providerTurnId: "turn-1",
          startedAt: start,
          completedAt: null,
          streaming: true,
        },
      ] as unknown as TelemetryTurnItem[];
      const makeProj = (outputTokens: number, updatedAt: string) => ({
        providerTurns: [
          {
            id: "turn-1",
            providerThreadId: "pt-1",
            runAttemptId: null,
            status: "running",
            startedAt: start,
            completedAt: null,
            tokenUsage: {
              usedTokens: 1_000,
              inputTokens: 900,
              outputTokens,
              updatedAt,
            },
          } as unknown as TelemetryProviderTurn,
        ],
        turnItems: items,
        activeProviderThreadId: "pt-1",
      });

      push!(makeProj(100, "2026-06-01T12:00:02.000Z"));
      expect(seen).toEqual([50]);

      // Within the 1s throttle window: deferred until timer fires.
      clock += 200;
      push!(makeProj(200, "2026-06-01T12:00:02.500Z"));
      expect(seen).toEqual([50]);

      clock += 800;
      vi.advanceTimersByTime(800);
      expect(seen).toEqual([50, 80]);

      unsubscribe();

      // Verify scoped registry cleans up and re-subscribes without duplicate active sources.
      let activeSources = 0;
      const registry = createScopedLiveOutputSpeedRegistry((_ref, _cb) => {
        activeSources += 1;
        return () => {
          activeSources -= 1;
        };
      });
      const ref = {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      };
      const u1 = registry.subscribe(ref, () => {});
      const u2 = registry.subscribe(ref, () => {});
      expect(activeSources).toBe(1);
      u1();
      expect(activeSources).toBe(1);
      u2();
      expect(activeSources).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("thread stats aggregation and formatting", () => {
  it("excludes rolled-back runs, prefers complete turn aggregates, and avoids 1m 60s rounding", () => {
    const keptTurn = {
      id: "t1",
      providerThreadId: "pt-1",
      runAttemptId: "att-1",
      status: "completed",
      startedAt: null,
      completedAt: null,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 1000,
        cachedInputTokens: 500,
        outputTokens: 100,
      },
    } as unknown as TelemetryProviderTurn;
    const rolledBackTurn = {
      id: "t2",
      providerThreadId: "pt-1",
      runAttemptId: "att-2",
      status: "completed",
      startedAt: null,
      completedAt: null,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 1200,
        cachedInputTokens: 0,
        outputTokens: 300,
      },
    } as unknown as TelemetryProviderTurn;

    const projection = {
      thread: { activeProviderThreadId: "pt-1" },
      runs: [
        { id: "run-1", status: "completed", startedAt: null, completedAt: null },
        { id: "run-2", status: "rolled_back", startedAt: null, completedAt: null },
      ],
      attempts: [
        { id: "att-1", runId: "run-1" },
        { id: "att-2", runId: "run-2" },
      ],
      providerTurns: [keptTurn, rolledBackTurn],
      turnItems: [
        { type: "command_execution" },
        { type: "file_change" },
        { type: "assistant_message" },
        { type: "dynamic_tool" },
      ],
      messages: [{ id: "m1" }, { id: "m2" }],
    };

    const derived = deriveThreadTelemetryStats({
      projection: projection as never,
      usage: {
        usedTokens: 500,
        totalProcessedTokens: 99_999, // compaction beforeTokenCount with null I/O must not override turn total
        maxTokens: 10_000,
        remainingTokens: 9_500,
        usedPercentage: 5,
        remainingPercentage: 95,
        inputTokens: 100,
        cachedInputTokens: 10, // 10% single-call cache must NOT beat 50% complete turn cache
        outputTokens: 20,
        reasoningOutputTokens: null,
        lastUsedTokens: null,
        lastInputTokens: null,
        lastCachedInputTokens: null,
        lastOutputTokens: null,
        lastReasoningOutputTokens: null,
        toolUses: null,
        durationMs: 119_600,
        compactsAutomatically: true,
        autoCompactThreshold: 8_000,
        cost: { amount: 0.042, currency: "USD" },
        updatedAt: "2026-06-01T12:00:00.000Z",
      },
    });

    expect(derived.turnCount).toBe(1);
    expect(derived.totalTokens).toBe(1100);
    expect(derived.avgCacheHit).toBe("50.0%");
    expect(derived.toolCount).toBe(3);
    expect(derived.duration).toEqual({ kind: "minutes", minutes: 2, seconds: 0 });
    expect(splitTelemetryDuration(119_600)).toEqual({ kind: "minutes", minutes: 2, seconds: 0 });

    const agg = aggregateThreadTurnStats([keptTurn], "pt-1");
    expect(formatCacheHitRate(agg?.cacheRead, agg?.cacheInput)).toBe("50.0%");
    expect(countToolSteps(projection.turnItems as never)).toBe(3);
    expect(formatPercentCompact(3.54)).toBe("3.5%");
    expect(formatOutputSpeedText(28.4, "en", true)).toBe("≈28");
    expect(formatCostAmount({ amount: 0.042, currency: "USD" })).toBe("$0.042");
  });
});
