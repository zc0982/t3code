// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type { AntigravityAuthMethod, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import { antigravityUsageEnvironment } from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

class AntigravityUsageError extends Schema.TaggedError<AntigravityUsageError>()(
  "AntigravityUsageError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.detail;
  }
}

// A subcommand, unlike `-p /usage`, can never become a model turn; CLIs without it reject `--json`.
const USAGE_ARGS = ["usage", "--json"] as const;
const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
};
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
  num_turns: Schema.Literal(0),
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
        label: `${bucketFamily(bucket.id, group.name)} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        kind: window?.kind ?? "other",
        usedPercent: (1 - Math.max(0, Math.min(1, remaining))) * 100,
        ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return [...windows.values()];
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly environment: NodeJS.ProcessEnv;
  readonly resolveExecutable: Effect.Effect<
    { readonly executablePath: string },
    AntigravityInstallationError
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const acpDirectory = path.resolve(path.join(input.profileDirectory, "antigravity-acp"));
  // `agy usage` reads `<home>/.gemini/antigravity-cli`, ignoring `GEMINI_HOME`. An isolated home
  // points that at the ACP sign-in with an empty config so no user MCP servers start.
  const usageHome = path.resolve(path.join(input.profileDirectory, "t3-usage"));
  const geminiDirectory = path.join(usageHome, ".gemini");
  const cliDirectory = path.join(geminiDirectory, "antigravity-cli");
  const legacyCliDirectory = path.join(usageHome, "antigravity-cli");

  const linkSignIn = Effect.gen(function* () {
    const legacyLink = yield* fs
      .readLink(legacyCliDirectory)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (legacyLink !== undefined) {
      yield* fs.remove(legacyCliDirectory).pipe(Effect.ignore);
    }
    const existing = yield* fs.readLink(cliDirectory).pipe(Effect.orElseSucceed(() => undefined));
    if (
      existing !== undefined &&
      path.resolve(path.dirname(cliDirectory), existing) === acpDirectory
    ) {
      return;
    }
    yield* fs.makeDirectory(geminiDirectory, { recursive: true, mode: 0o700 });
    if (existing !== undefined) yield* fs.remove(cliDirectory);
    yield* Effect.tryPromise({
      try: () =>
        NodeFSP.symlink(acpDirectory, cliDirectory, platform === "win32" ? "junction" : "dir"),
      catch: (cause) =>
        new AntigravityUsageError({ detail: "Could not link the Antigravity sign-in.", cause }),
    });
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const signInMissing = makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: "Sign in with Google to see Antigravity limits.",
    });
    if (!(yield* fs.exists(acpDirectory))) return signInMissing;
    yield* linkSignIn;
    const { executablePath } = yield* input.resolveExecutable;
    const result = yield* spawnAndCollect(
      executablePath,
      ChildProcess.make(executablePath, USAGE_ARGS, {
        cwd: usageHome,
        env: antigravityUsageEnvironment(
          input.environment,
          input.authMethod,
          usageHome,
          geminiDirectory,
        ),
        extendEnv: false,
        shell: false,
        stdin: "ignore",
      }),
    );
    const windows = antigravityUsageWindows(result.stdout);
    if (windows === undefined) {
      if (/sign in/i.test(`${result.stdout}\n${result.stderr}`)) return signInMissing;
      return yield* new AntigravityUsageError({
        detail: `agy usage exited ${result.code} without a usage answer.`,
      });
    }
    if (windows.length === 0) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
    }
    return makeUsageLimits({ checkedAt, windows });
  });

  const probe = read.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.timeout("45 seconds"),
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Effect.logWarning("Could not read Antigravity limits.", { error });
        return makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          reason: "probeFailed",
          message: "Could not read Antigravity limits. Refresh limits to retry.",
        });
      }),
    ),
  );
  return { probe };
});
