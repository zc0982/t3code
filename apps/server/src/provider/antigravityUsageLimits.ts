import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  ANTIGRAVITY_TOKEN_FILE,
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh limits to retry.";

// Untouched buckets report a 1970 placeholder instead of a reset time.
const EARLIEST_RESET = Date.UTC(2000, 0, 1);

const UsageBucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  num_turns: Schema.optional(Schema.Literal(0)),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function bucketFamily(bucketId: string, groupName: string | undefined): string {
  const group = groupName?.trim();
  if (bucketId.startsWith("gemini-argon-")) return group || "Gemini Argon";
  if (bucketId.startsWith("gemini-carbon-")) return group || "Gemini Carbon";
  if (bucketId.startsWith("gemini-")) return "Gemini";
  if (bucketId.startsWith("3p-")) return "Claude & GPT (shared)";
  return group || bucketId;
}

/** Windows from `agy usage --json`, or undefined when the output is not a successful usage answer. */
export function antigravityUsageWindows(
  stdout: string,
): ReadonlyArray<ServerProviderUsageWindow> | undefined {
  const output = Option.getOrUndefined(decodeUsageOutput(stdout.trim()));
  if (output?.status !== "SUCCESS") return undefined;
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of output.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const remaining = bucket.remaining_fraction;
      if (remaining === undefined || !Number.isFinite(remaining)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = Option.filter(
        DateTime.make(bucket.reset_time ?? ""),
        (time) => DateTime.toEpochMillis(time) > EARLIEST_RESET,
      );
      windows.set(bucket.id, {
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${bucketFamily(bucket.id, group.name)} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - remaining) * 100),
        ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return [...windows.values()];
}

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  stderr: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const windows = antigravityUsageWindows(stdout);
  if (windows === undefined) {
    if (/sign in/i.test(`${stdout}\n${stderr}`)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const caBundlePath = yield* resolveAntigravityCaBundle(
    yield* HostProcess.Platform,
    input.environment,
  );
  const tokenPath = path.join(input.profileDirectory, "antigravity-acp", ANTIGRAVITY_TOKEN_FILE);
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(usageHome, ".gemini", "antigravity-cli", ANTIGRAVITY_TOKEN_FILE);

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    if (!(yield* fs.exists(tokenPath))) {
      yield* fs.remove(usageTokenPath, { force: true });
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    // Copy each time so the read follows the instance's current sign-in, not an older account.
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
    yield* fs.copyFile(tokenPath, usageTokenPath);
    yield* fs.chmod(usageTokenPath, 0o600);
    const env = antigravityUsageEnvironment(
      input.environment,
      input.authMethod,
      usageHome,
      caBundlePath,
    );
    const resolved = yield* resolveSpawnCommand(executable.executablePath, ["usage", "--json"], {
      env,
    });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) === 0) {
      return antigravityUsageOutputToLimits(stdout.text, stderr.text, checkedAt);
    }
    if (/please sign in/i.test(`${stdout.text}\n${stderr.text}`)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // Only the address is decoded, so the same account merges across machines and instances.
    accountEmail:
      input.authMethod === "oauth-personal" || input.authMethod === "oauth-business"
        ? fs.readFileString(tokenPath).pipe(
            Effect.map(
              (text) =>
                Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined,
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined,
    // Sign-out removes the copied credential with the instance's own.
    clear: fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore),
  };
});
