import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError, type ProviderAuthState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { makeClaudeAuth } from "./ClaudeAuth.ts";

const instanceId = ProviderInstanceId.make("claude-work");
const owner = "client-session-1";

interface FakePtyHarness {
  readonly spawnInput: PtyAdapter.PtySpawnInput;
  readonly writes: Array<string | Buffer>;
  readonly resizes: Array<{ cols: number; rows: number }>;
  readonly kills: Array<string | undefined>;
  emitData: (data: string) => void;
  emitExit: (exitCode: number, signal?: number | null) => void;
}

function makeTestHarness(options?: {
  readonly enabled?: boolean;
  readonly accountKey?: string;
  readonly platform?: NodeJS.Platform;
  readonly withPty?: boolean;
  readonly prepareHome?: Effect.Effect<void, ProviderSetupError>;
  readonly logoutExitCode?: number;
  readonly resolveExecutable?: (cmd: string) => string;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  return Effect.gen(function* () {
    const events: Array<string> = [];
    const changedCalls: Array<boolean> = [];
    const logoutSpawns: Array<{ command: string; args: ReadonlyArray<string>; cwd?: string }> = [];
    let invalidateCount = 0;
    const spawned = yield* Deferred.make<FakePtyHarness>();
    const ptyKilled = yield* Deferred.make<string | undefined>();

    const ptyAdapterLayer =
      options?.withPty === false
        ? Layer.empty
        : Layer.succeed(PtyAdapter.PtyAdapter, {
            spawn: (spawnInput) =>
              Effect.gen(function* () {
                const dataListeners = new Set<(data: string) => void>();
                const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
                const writes: Array<string | Buffer> = [];
                const resizes: Array<{ cols: number; rows: number }> = [];
                const kills: Array<string | undefined> = [];

                const harness: FakePtyHarness = {
                  spawnInput,
                  writes,
                  resizes,
                  kills,
                  emitData: (data) => {
                    for (const listener of dataListeners) listener(data);
                  },
                  emitExit: (exitCode, signal = null) => {
                    for (const listener of exitListeners) listener({ exitCode, signal });
                  },
                };

                const processHandle: PtyAdapter.PtyProcess = {
                  pid: 4242,
                  write: (data) => {
                    writes.push(data);
                  },
                  resize: (cols, rows) => {
                    resizes.push({ cols, rows });
                  },
                  kill: (signal) => {
                    kills.push(signal);
                    Deferred.doneUnsafe(ptyKilled, Effect.succeed(signal));
                  },
                  onData: (cb) => {
                    dataListeners.add(cb);
                    return () => {
                      dataListeners.delete(cb);
                    };
                  },
                  onExit: (cb) => {
                    exitListeners.add(cb);
                    return () => {
                      exitListeners.delete(cb);
                    };
                  },
                };

                events.push("pty-spawned");
                yield* Deferred.succeed(spawned, harness);
                return processHandle;
              }),
          });

    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) {
        logoutSpawns.push({
          command: command.command,
          args: command.args.map(String),
          ...(command.options.cwd === undefined ? {} : { cwd: command.options.cwd }),
        });
      }
      events.push("logout-spawned");
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(options?.logoutExitCode ?? 0));
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(4243),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });

    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      ptyAdapterLayer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(SpawnExecutableResolution, options?.resolveExecutable ?? ((cmd) => cmd)),
      Layer.succeed(HostProcess.Platform, options?.platform ?? "darwin"),
    );

    const auth = yield* makeClaudeAuth({
      instanceId,
      binaryPath: "/usr/local/bin/claude",
      cwd: "/tmp/claude-cwd",
      accountKey: options?.accountKey ?? "shadow:work",
      enabled: options?.enabled ?? true,
      environment: options?.environment ?? {
        CLAUDE_CONFIG_DIR: "/tmp/claude-work-shadow",
        PATH: "/usr/local/bin:/usr/bin",
      },
      prepareHome:
        options?.prepareHome ??
        Effect.sync(() => {
          events.push("prepare-home");
        }),
      onChanged: (signedIn) =>
        Effect.sync(() => {
          changedCalls.push(signedIn);
          events.push(`changed:${signedIn}`);
        }),
      invalidate: Effect.sync(() => {
        invalidateCount += 1;
        events.push("invalidate");
      }),
    }).pipe(Effect.provide(layer));

    const waitForState = (predicate: (state: ProviderAuthState) => boolean) =>
      auth.subscribe(owner).pipe(
        Stream.filter(predicate),
        Stream.runHead,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.die("Auth stream ended before matching expected state."),
            onSome: Effect.succeed,
          }),
        ),
      );

    return {
      auth,
      events,
      changedCalls,
      logoutSpawns,
      invalidateCount: () => invalidateCount,
      awaitPty: () => Deferred.await(spawned),
      awaitKill: () => Deferred.await(ptyKilled),
      waitForState,
    };
  });
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ClaudeAuth", (it) => {
  it.effect("exposes credentialBinding and detects /logout prompt only when enabled", () =>
    Effect.gen(function* () {
      const enabled = yield* makeTestHarness({ enabled: true, accountKey: "shadow:1" });
      assert.deepStrictEqual(enabled.auth.credentialBinding, {
        owner: "provider",
        key: "claude:auth:shadow:1",
      });
      assert.isTrue(enabled.auth.isLogoutPrompt?.("/logout", false) ?? false);
      assert.isTrue(enabled.auth.isLogoutPrompt?.("  /logout  ", false) ?? false);
      assert.isFalse(enabled.auth.isLogoutPrompt?.("/logout", true) ?? true);
      assert.isFalse(enabled.auth.isLogoutPrompt?.("logout", false) ?? true);

      const disabled = yield* makeTestHarness({ enabled: false, accountKey: "shadow:1" });
      assert.isFalse(disabled.auth.isLogoutPrompt?.("/logout", false) ?? true);
      yield* disabled.auth.start(owner);
      const disabledFailed = yield* disabled.waitForState((state) => state.phase === "failed");
      assert.include((disabledFailed.message ?? "").toLowerCase(), "enable this provider");
    }),
  );

  it.effect("fails sign-in cleanly when PtyAdapter is unavailable", () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness({ withPty: false });
      const initial = yield* harness.auth.start(owner);
      assert.isNotNull(initial.flowId);
      const failed = yield* harness.waitForState((state) => state.phase === "failed");
      assert.include((failed.message ?? "").toLowerCase(), "interactive sign-in");
      assert.deepStrictEqual(harness.changedCalls, []);
    }),
  );

  it.effect(
    "prepares home, suppresses BROWSER on POSIX, strips ANSI around authorizationUrl, and completes on exit 0",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeTestHarness({ platform: "darwin" });
        const subFiber = yield* harness
          .waitForState((state) => state.phase === "waiting" && state.authorizationUrl !== null)
          .pipe(Effect.forkScoped);

        const started = yield* harness.auth.start(owner, Effect.void, "claudeai");
        assert.isNotNull(started.flowId);

        const pty = yield* harness.awaitPty();
        assert.deepStrictEqual(pty.spawnInput.args, ["auth", "login", "--claudeai"]);
        assert.equal(pty.spawnInput.env.BROWSER, "/usr/bin/true");
        assert.equal(pty.spawnInput.env.CLAUDE_CONFIG_DIR, "/tmp/claude-work-shadow");
        assert.equal(pty.spawnInput.cwd, "/tmp/claude-cwd");
        assert.isBelow(
          harness.events.indexOf("prepare-home"),
          harness.events.indexOf("pty-spawned"),
        );

        const waiting = yield* harness.waitForState(
          (state) => state.phase === "waiting" && state.interaction?.type === "terminal",
        );
        const interaction = waiting.interaction!;
        assert.equal(interaction.type, "terminal");

        pty.emitData(
          "\u001b[36mOpen this link:\u001b[0m \u001b[4mhttps://claude.ai/oauth/authorize?code=abc&state=xyz\u001b[0m\r\n",
        );

        const withUrl = yield* Fiber.join(subFiber);
        assert.equal(
          withUrl.authorizationUrl,
          "https://claude.ai/oauth/authorize?code=abc&state=xyz",
        );

        yield* harness.auth.respond!(owner, {
          instanceId,
          flowId: waiting.flowId!,
          interactionId: interaction.id,
          response: {
            type: "terminal",
            data: "y\r",
            size: { cols: 120, rows: 40 },
          },
        });
        assert.deepStrictEqual(pty.resizes, [{ cols: 120, rows: 40 }]);
        assert.deepStrictEqual(pty.writes, ["y\r"]);

        pty.emitExit(0);
        const succeeded = yield* harness.waitForState((state) => state.phase === "succeeded");
        assert.isNull(succeeded.authorizationUrl);
        assert.deepStrictEqual(harness.changedCalls, [true]);
        yield* harness.auth.invalidate!;
        assert.equal(harness.invalidateCount(), 1);
      }),
  );

  it.effect(
    "extracts the unbroken authorizationUrl from an OSC-8 hyperlink even when visible text wraps",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeTestHarness({ platform: "darwin" });
        const fullUrl =
          "https://claude.ai/oauth/authorize?client_id=abc123&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=xyz789_very_long_state";
        const subFiber = yield* harness
          .waitForState((state) => state.phase === "waiting" && state.authorizationUrl === fullUrl)
          .pipe(Effect.forkScoped);

        yield* harness.auth.start(owner, Effect.void, "claudeai");
        const pty = yield* harness.awaitPty();
        yield* harness.waitForState(
          (state) => state.phase === "waiting" && state.interaction?.type === "terminal",
        );

        pty.emitData(
          `If the browser didn't open, visit:\r\n\u001b]8;;${fullUrl}\u0007${fullUrl.slice(0, 64)}\r\n${fullUrl.slice(64)}\u001b]8;;\u0007\r\n`,
        );

        const withUrl = yield* Fiber.join(subFiber);
        assert.equal(withUrl.authorizationUrl, fullUrl);

        pty.emitExit(0);
        yield* harness.waitForState((state) => state.phase === "succeeded");
      }),
  );

  it.effect("passes --console and --sso flags and uses win32 BROWSER no-op command", () =>
    Effect.gen(function* () {
      const consoleHarness = yield* makeTestHarness({ platform: "win32" });
      yield* consoleHarness.auth.start(owner, Effect.void, "console");
      const consolePty = yield* consoleHarness.awaitPty();
      assert.deepStrictEqual(consolePty.spawnInput.args, ["auth", "login", "--console"]);
      assert.equal(consolePty.spawnInput.env.BROWSER, "cmd /c exit 0");
      yield* consoleHarness.waitForState((state) => state.phase === "waiting");
      consolePty.emitExit(1);
      yield* consoleHarness.waitForState((state) => state.phase === "failed");
      assert.deepStrictEqual(consoleHarness.changedCalls, []);

      const ssoHarness = yield* makeTestHarness({ platform: "linux" });
      yield* ssoHarness.auth.start(owner, Effect.void, "sso");
      const ssoPty = yield* ssoHarness.awaitPty();
      assert.deepStrictEqual(ssoPty.spawnInput.args, ["auth", "login", "--sso"]);
      assert.equal(ssoPty.spawnInput.env.BROWSER, "/usr/bin/true");
      yield* ssoHarness.waitForState((state) => state.phase === "waiting");
      ssoPty.emitExit(0);
      yield* ssoHarness.waitForState((state) => state.phase === "succeeded");
    }),
  );

  it.effect("kills the PTY and cancels when cancelled mid-flow", () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness();
      const started = yield* harness.auth.start(owner, Effect.void, "claudeai");
      yield* harness.awaitPty();
      yield* harness.waitForState((state) => state.phase === "waiting");

      yield* harness.auth.cancel(owner, started.flowId!);
      yield* harness.awaitKill();
      const cancelled = yield* harness.waitForState((state) => state.phase === "cancelled");
      assert.equal(cancelled.phase, "cancelled");
      assert.deepStrictEqual(harness.changedCalls, []);
    }),
  );

  it.effect("runs stopSessions, spawns claude auth logout, and notifies onChanged(false)", () =>
    Effect.gen(function* () {
      const harness = yield* makeTestHarness();
      const stopped = Effect.sync(() => {
        harness.events.push("stop-sessions");
      });

      const state = yield* harness.auth.logout(stopped);
      assert.equal(state.phase, "idle");
      assert.equal(harness.logoutSpawns.length, 1);
      assert.deepStrictEqual(harness.logoutSpawns[0], {
        command: "/usr/local/bin/claude",
        args: ["auth", "logout"],
        cwd: "/tmp/claude-cwd",
      });
      assert.deepStrictEqual(harness.changedCalls, [false]);
      assert.isBelow(
        harness.events.indexOf("stop-sessions"),
        harness.events.indexOf("logout-spawned"),
      );
    }),
  );

  it.effect(
    "skips docs links, rejoins soft-wrapped URLs, waits for plain-text termination, and runs Windows .cmd shims via single-string cmd.exe args",
    () =>
      Effect.gen(function* () {
        // 1. Docs URL before wrapped chunked OAuth URL -> waits for termination & rejoins cleanly
        const wrapHarness = yield* makeTestHarness();
        const oauthUrl =
          "https://claude.ai/oauth/authorize?client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=wrapped_state_token_12345678901234567890";
        const splitAt = 128;
        const firstPart = oauthUrl.slice(0, splitAt);
        const secondPart = oauthUrl.slice(splitAt);
        assert.isAbove(firstPart.length, 76);
        assert.isBelow(secondPart.length, 76);

        const subFiber = yield* wrapHarness
          .waitForState((state) => state.phase === "waiting" && state.authorizationUrl !== null)
          .pipe(Effect.forkScoped);

        const started = yield* wrapHarness.auth.start(owner, Effect.void, "claudeai");
        const pty = yield* wrapHarness.awaitPty();
        yield* wrapHarness.waitForState(
          (state) => state.phase === "waiting" && state.interaction?.type === "terminal",
        );

        pty.emitData("Help: https://docs.anthropic.com/en/docs/claude-code/overview\r\n");
        pty.emitData(`${firstPart}\r\n${secondPart.slice(0, 12)}`);
        // Give the background transcript fiber a turn while the plain-text URL is still unterminated
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const stillWaiting = yield* wrapHarness.waitForState((state) => state.phase === "waiting");
        assert.isNull(stillWaiting.authorizationUrl);

        pty.emitData(`${secondPart.slice(12)}\r\n`);
        const withUrl = yield* Fiber.join(subFiber);
        assert.equal(withUrl.authorizationUrl, oauthUrl);
        yield* wrapHarness.auth.cancel(owner, started.flowId!);
        yield* wrapHarness.awaitKill();

        // 2. Windows .cmd wrapper spawns cmd.exe with single-string /d /s /c args
        const winCmdHarness = yield* makeTestHarness({
          platform: "win32",
          resolveExecutable: () => "C:\\Users\\tester\\AppData\\Roaming\\npm\\claude.cmd",
          environment: {
            ComSpec: "C:\\Windows\\System32\\cmd.exe",
            CLAUDE_CONFIG_DIR: "C:\\Users\\tester\\.claude-work",
          },
        });
        const winStarted = yield* winCmdHarness.auth.start(owner, Effect.void, "claudeai");
        const winPty = yield* winCmdHarness.awaitPty();
        yield* winCmdHarness.waitForState((state) => state.phase === "waiting");
        assert.equal(winPty.spawnInput.shell, "C:\\Windows\\System32\\cmd.exe");
        assert.typeOf(winPty.spawnInput.args, "string");
        assert.include(String(winPty.spawnInput.args), "/d /s /c ");
        assert.include(String(winPty.spawnInput.args), "claude.cmd");
        assert.include(String(winPty.spawnInput.args), "--claudeai");
        yield* winCmdHarness.auth.cancel(owner, winStarted.flowId!);
        yield* winCmdHarness.awaitKill();
      }),
  );
});
