import * as NodeUtil from "node:util";

import {
  ProviderSetupError,
  SignInUrl,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@t3tools/shared/shell";

const MAX_TRANSCRIPT_BYTES = 16_384;
const AUTH_TIMEOUT_MS = 300_000;

const CLAUDE_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "claudeai",
    name: "Claude subscription",
    description: "Sign in with your Claude Pro, Max, or Team account.",
    type: "terminal",
  },
  {
    id: "console",
    name: "Anthropic Console",
    description: "Sign in with Anthropic Console API billing.",
    type: "terminal",
  },
  {
    id: "sso",
    name: "Single sign-on (SSO)",
    description: "Sign in with your organization SSO.",
    type: "terminal",
  },
];

const LOGIN_FLAGS: Readonly<Record<string, string>> = {
  claudeai: "--claudeai",
  console: "--console",
  sso: "--sso",
};

const decodeSignInUrl = Schema.decodeUnknownOption(SignInUrl);
const OSC8_HTTPS_URL =
  /\u001b\]8;[^;\u0007\u001b]*;(https:\/\/[^\u0007\u001b\s"'<>]+)(?:\u0007|\u001b\\)/gi;
const PLAIN_HTTPS_URL = /https:\/\/[^\s"'<>]+/gi;
const SOFT_WRAP_COLUMN_THRESHOLD = 76;

function isDocsOrHelpUrl(url: string): boolean {
  const parsed = URL.parse(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  if (
    host === "docs.anthropic.com" ||
    host === "support.anthropic.com" ||
    host === "status.anthropic.com" ||
    host === "support.claude.com" ||
    host === "status.claude.com"
  ) {
    return true;
  }
  return (host === "code.claude.com" || host === "docs.claude.com") && pathname.startsWith("/docs");
}

function isLikelyClaudeAuthUrl(url: string): boolean {
  if (isDocsOrHelpUrl(url)) return false;
  const parsed = URL.parse(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const params = parsed.searchParams;
  const hasOAuthParams =
    params.has("client_id") ||
    params.has("code_challenge") ||
    params.has("redirect_uri") ||
    params.has("state");
  if (hasOAuthParams || pathname.includes("/oauth/")) return true;
  const hasAuthPath =
    pathname.includes("/oauth") ||
    pathname.includes("/authorize") ||
    pathname.includes("/login") ||
    pathname.includes("/sso");
  return (
    hasAuthPath &&
    (host === "claude.ai" ||
      host.endsWith(".claude.ai") ||
      host === "console.anthropic.com" ||
      host === "platform.claude.com" ||
      host === "claude.com")
  );
}

function pickBestAuthUrl(candidates: ReadonlyArray<string>): string | null {
  const nonDocs = candidates.filter((url) => !isDocsOrHelpUrl(url));
  return nonDocs.find(isLikelyClaudeAuthUrl) ?? nonDocs[0] ?? null;
}

function canJoinWrappedUrlContinuation(
  previousLine: string,
  nextLine: string,
): { readonly token: string; readonly fullLine: boolean } | null {
  if (nextLine.length === 0 || /^\s/.test(nextLine)) return null;
  const match = /^([^\s"'<>]+)/.exec(nextLine);
  if (!match) return null;
  const token = match[1]!;
  const remainder = nextLine.slice(token.length);
  const fullLine = remainder.length === 0;
  const previousLikelyWrapped =
    previousLine.length >= SOFT_WRAP_COLUMN_THRESHOLD || /[=%&/?._~:+@-]$/.test(previousLine);
  const tokenHasUrlSyntax = /[=%&/?#._~:+@-]/.test(token);
  if (!previousLikelyWrapped && !tokenHasUrlSyntax) return null;
  if (!fullLine && !tokenHasUrlSyntax && /^[A-Z][a-z]+$/.test(token)) return null;
  return { token, fullLine };
}

function extractPlainTextAuthUrl(transcript: string): string | null {
  const plain = NodeUtil.stripVTControlCharacters(transcript).replace(/\r\n?/g, "\n");
  const lines = plain.split("\n");
  const candidates: Array<string> = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    PLAIN_HTTPS_URL.lastIndex = 0;
    for (const match of line.matchAll(PLAIN_HTTPS_URL)) {
      const startCol = match.index ?? 0;
      let raw = match[0]!;
      let endLine = lineIndex;
      let endCol = startCol + raw.length;

      while (endCol === lines[endLine]!.length && endLine + 1 < lines.length) {
        const nextLine = lines[endLine + 1]!;
        const continuation = canJoinWrappedUrlContinuation(lines[endLine]!, nextLine);
        if (!continuation) break;
        raw += continuation.token;
        endLine += 1;
        endCol = continuation.token.length;
        if (!continuation.fullLine) break;
      }

      const cleaned = raw.replace(/[.,;:!?)]+$/, "");
      const hasMoreContent =
        endLine < lines.length - 1
          ? endLine < lines.length - 2 ||
            lines[lines.length - 1]!.length > 0 ||
            (lines[endLine]!.length < SOFT_WRAP_COLUMN_THRESHOLD &&
              !/[=%&/?._~:+@-]$/.test(cleaned))
          : endCol < lines[endLine]!.length;
      if (!hasMoreContent) continue;

      const decoded = decodeSignInUrl(cleaned);
      if (Option.isSome(decoded)) {
        candidates.push(decoded.value);
      }
    }
  }

  return pickBestAuthUrl(candidates);
}

function extractClaudeAuthUrl(transcript: string): string | null {
  // Prefer OSC-8 hyperlink targets: PTY wrapping can split long visible URLs across lines.
  const osc8Candidates: Array<string> = [];
  for (const match of transcript.matchAll(OSC8_HTTPS_URL)) {
    const target = match[1];
    if (!target) continue;
    const decoded = decodeSignInUrl(target);
    if (Option.isSome(decoded)) osc8Candidates.push(decoded.value);
  }
  const osc8Match = pickBestAuthUrl(osc8Candidates);
  if (osc8Match !== null) return osc8Match;

  return extractPlainTextAuthUrl(transcript);
}

function cleanProcessEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export const makeClaudeAuth = Effect.fn("makeClaudeAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly accountKey: string;
  readonly enabled: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly prepareHome: Effect.Effect<void, ProviderSetupError>;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
  readonly invalidate?: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const spawnExecutableResolution = yield* SpawnExecutableResolution;
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `claude:auth:${options.accountKey}` },
    methods: Effect.succeed(CLAUDE_AUTH_METHODS),
    defaultMethodId: "claudeai",
    timeoutMs: AUTH_TIMEOUT_MS,
    authenticate: (methodId, context) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!options.enabled) {
            return yield* failure("start", "Enable this provider before signing in.");
          }
          yield* options.prepareHome;
          if (Option.isNone(pty)) {
            return yield* failure(
              "start",
              "Interactive sign-in is unavailable on this environment. Run `claude auth login` in a terminal.",
            );
          }
          const flag = LOGIN_FLAGS[methodId] ?? "--claudeai";
          const loginEnv: NodeJS.ProcessEnv = {
            ...cleanProcessEnv(options.environment),
            // Prevent the server host from popping its own browser when clients open the URL.
            BROWSER: platform === "win32" ? "cmd /c exit 0" : "/usr/bin/true",
          };
          const spawnCommand = yield* resolveSpawnCommand(
            options.binaryPath,
            ["auth", "login", flag],
            { env: loginEnv, bypassNpmShim: true },
          ).pipe(
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(SpawnExecutableResolution, spawnExecutableResolution),
          );
          const ptySpawn = spawnCommand.shell
            ? {
                shell: loginEnv.ComSpec?.trim() || loginEnv.COMSPEC?.trim() || "cmd.exe",
                args: `/d /s /c "${spawnCommand.command}"`,
              }
            : {
                shell: spawnCommand.command,
                args: [...spawnCommand.args],
              };
          const exited = yield* Deferred.make<number>();
          const output = yield* Queue.sliding<string>(64);
          const process = yield* pty.value
            .spawn({
              shell: ptySpawn.shell,
              args: ptySpawn.args,
              cwd: options.cwd,
              cols: 120,
              rows: 24,
              env: loginEnv,
            })
            .pipe(
              Effect.mapError((cause) =>
                failure("start", "Could not open the Claude sign-in terminal.", cause),
              ),
            );

          const detachData = process.onData((data) => {
            Queue.offerUnsafe(output, data.slice(-MAX_TRANSCRIPT_BYTES));
          });
          const detachExit = process.onExit(({ exitCode }) => {
            Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              detachData();
              detachExit();
              try {
                process.kill();
              } catch {}
            }),
          );

          let transcript = "";
          let outputOffset = 0;
          let authorizationUrl: string | null = null;

          const update = () =>
            context.setInteraction(
              { type: "terminal", id: "terminal", output: transcript, outputOffset },
              (response) =>
                response.type === "terminal"
                  ? Effect.try({
                      try: () => {
                        if (response.size) process.resize(response.size.cols, response.size.rows);
                        if (response.data)
                          process.write(PtyAdapter.ptyInput(response.data, response.binary));
                      },
                      catch: () =>
                        failure("respond", "The Claude sign-in terminal is no longer available."),
                    })
                  : Effect.void,
              undefined,
              { authorizationUrl },
            );

          yield* update();
          yield* Queue.take(output).pipe(
            Effect.flatMap((data) => {
              outputOffset += data.length;
              transcript = (transcript + data).slice(-MAX_TRANSCRIPT_BYTES);
              authorizationUrl = extractClaudeAuthUrl(transcript) ?? authorizationUrl;
              return update();
            }),
            Effect.forever,
            Effect.forkScoped,
          );

          const exitCode = yield* Deferred.await(exited);
          if (exitCode !== 0) {
            return yield* failure("start", "Claude sign-in did not finish successfully.");
          }
          yield* context.verifying;
          yield* options.onChanged(true);
        }),
      ),
    logout: Effect.gen(function* () {
      const logoutEnv = cleanProcessEnv(options.environment);
      const spawnCommand = yield* resolveSpawnCommand(options.binaryPath, ["auth", "logout"], {
        env: logoutEnv,
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(SpawnExecutableResolution, spawnExecutableResolution),
      );
      const command = ChildProcess.make(spawnCommand.command, [...spawnCommand.args], {
        cwd: options.cwd,
        env: logoutEnv,
        shell: spawnCommand.shell,
      });
      const exitCode = yield* spawner
        .exitCode(command)
        .pipe(
          Effect.mapError((cause) => failure("logout", "Could not sign out of Claude.", cause)),
        );
      if (exitCode !== 0) {
        return yield* failure("logout", "Could not sign out of Claude.");
      }
      yield* options.onChanged(false);
    }),
  });

  return {
    ...controller,
    ...(options.invalidate === undefined
      ? {}
      : {
          invalidate: (controller.invalidate ?? Effect.void).pipe(
            Effect.andThen(options.invalidate),
          ),
        }),
    isLogoutPrompt: (text, hasAttachments) =>
      options.enabled && !hasAttachments && text.trim().toLowerCase() === "/logout",
  } satisfies typeof controller;
});
