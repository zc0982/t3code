import {
  isSecretReference,
  requireSettingsSecretLiteral,
} from "@t3tools/contracts/settingsSecretValue";
import {
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlProviderAuth,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  firstNonEmptyLine,
  isExecutableOnPath,
  isMissingExecutable,
  providerAuth,
  type SourceControlManagedCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  parseGitRemoteHost,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as CnbClient from "../shared/definition.ts";
import * as CnbApi from "./CnbApi.ts";
import * as CnbCredentials from "./CnbCredentials.ts";
import * as Hosts from "./cnbHosts.ts";
import * as Json from "./cnbJson.ts";

const HOST = CnbClient.CNB_PUBLIC_HOST;
const LABEL = "CNB";
const LOGIN = "cnb login";
const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 3;

const INSTALL_HINT =
  "Install the CNB CLI with `npm install -g @cnbcool/cnb-cli`, then run `cnb login`, save a token in Settings, or set CNB_TOKEN on the server.";

const decodeAuthUser = Schema.decodeEffect(Schema.fromJsonString(Json.CnbAuthUser));
const decodeRepository = Schema.decodeEffect(Schema.fromJsonString(Json.CnbRepository));
const decodeHeadRef = Schema.decodeEffect(Schema.fromJsonString(Json.CnbHeadRef));
const decodePull = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPull));
const decodePullList = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPullList));
const decodeIssue = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssue));

export const makeDiscovery = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const api = yield* CnbApi.CnbApi;
  const credentials = yield* CnbCredentials.CnbCredentials;
  const environment = yield* HostProcess.Environment;

  const verifyUser = (host: string) =>
    api.request({ host, operation: "discovery", path: "/user" }).pipe(
      Effect.flatMap((raw) =>
        decodeAuthUser(raw).pipe(
          Effect.mapError(
            (cause) =>
              new CnbApi.CnbApiError({
                host,
                operation: "discovery",
                status: null,
                reason: "failed",
                detail: "CNB returned an unreadable account.",
                cause,
              }),
          ),
        ),
      ),
      Effect.timeoutOption("3 seconds"),
      Effect.flatMap((answer) =>
        Effect.fromOption(answer).pipe(
          Effect.mapError(
            (cause) =>
              new CnbApi.CnbApiError({
                host,
                operation: "discovery",
                status: null,
                reason: "failed",
                detail: "CNB did not answer in time. Refresh to try again.",
                cause,
              }),
          ),
        ),
      ),
      Effect.result,
    );

  const probe = Effect.fn("CnbSourceControlProvider.discovery")(function* (cwd: string) {
    const current = yield* sourceControlHost.settings
      .getWithSecrets(CnbClient.definition.kind)
      .pipe(Effect.orElseSucceed(() => undefined));
    const settings = readSourceControlHostSettings(
      CnbClient.settings,
      current?.sourceControlHosts[CnbClient.definition.kind],
    );

    const installed = yield* isExecutableOnPath("cnb");
    const versionResult = installed
      ? yield* sourceControlHost.process
          .run({
            operation: "source-control.discovery.probe",
            command: "cnb",
            args: ["--version"],
            cwd,
            allowNonZeroExit: true,
            timeoutMs: 5_000,
            maxOutputBytes: 8_000,
            appendTruncationMarker: true,
          })
          .pipe(Effect.result)
      : undefined;
    const cliAvailable =
      versionResult !== undefined &&
      (Result.isSuccess(versionResult) || !isMissingExecutable(versionResult.failure));
    const version =
      versionResult !== undefined && Result.isSuccess(versionResult)
        ? Option.orElse(firstNonEmptyLine(versionResult.success.stdout), () =>
            firstNonEmptyLine(versionResult.success.stderr),
          )
        : Option.none<string>();

    const hasSavedToken = (hostName: string) => {
      const token = settings.tokens[hostName];
      return isSecretReference(token) || (typeof token === "string" && token.trim() !== "");
    };
    const configured = yield* credentials.configuredHosts();
    const disabledAccounts = Object.entries(settings.hosts).flatMap(([rawHost, choice]) => {
      if (choice.enabled !== false) return [];
      const hostName = Hosts.normalizeCnbHost(rawHost);
      if (!hostName) return [];
      return [
        {
          host: hostName,
          account: choice.account ?? hostName,
          active: false,
          authenticated: false,
          error: "turned off in Settings.",
        },
      ];
    });
    const mergeDisabledAccounts = (
      accounts: NonNullable<SourceControlProviderAuth["accounts"]>,
    ): NonNullable<SourceControlProviderAuth["accounts"]> => {
      const present = new Set(accounts.map((entry) => entry.host));
      return [...accounts, ...disabledAccounts.filter((entry) => !present.has(entry.host))];
    };
    const targetHost =
      hasSavedToken(HOST) || CnbCredentials.environmentToken(HOST, environment) !== null
        ? HOST
        : (configured[0] ?? disabledAccounts[0]?.host ?? HOST);

    const item = (fields: {
      readonly auth: SourceControlProviderAuth;
      readonly available: boolean;
    }): SourceControlProviderDiscoveryItem => ({
      kind: CnbClient.definition.kind,
      label: LABEL,
      executable: "cnb",
      status: fields.available ? "available" : "missing",
      version,
      installHint: INSTALL_HINT,
      detail: Option.none(),
      auth: fields.auth,
    });

    if (settings.hosts[targetHost]?.enabled === false) {
      const accounts = mergeDisabledAccounts([]);
      return item({
        available: true,
        auth: {
          ...providerAuth({
            status: "unauthenticated",
            host: targetHost,
            detail: `${targetHost} is turned off in Settings.`,
          }),
          ...(accounts.length > 0 ? { accounts } : {}),
        },
      });
    }

    const saved = yield* Effect.result(
      requireSettingsSecretLiteral(settings.tokens[targetHost], current?.secretProviders ?? {}),
    );
    if (Result.isFailure(saved)) {
      const accounts = mergeDisabledAccounts([]);
      return item({
        available: true,
        auth: {
          ...providerAuth({
            status: "unauthenticated",
            host: targetHost,
            detail: saved.failure.message,
          }),
          ...(accounts.length > 0 ? { accounts } : {}),
        },
      });
    }

    const credentialResult = yield* Effect.result(credentials.get(targetHost));
    if (Result.isFailure(credentialResult)) {
      const error = credentialResult.failure;
      const accounts = mergeDisabledAccounts([]);
      if (error._tag === "CnbCliMissingError") {
        return item({
          available: accounts.length > 0,
          auth: {
            ...providerAuth({ status: "unknown", detail: INSTALL_HINT }),
            ...(accounts.length > 0 ? { accounts } : {}),
          },
        });
      }
      return item({
        available: cliAvailable || accounts.length > 0,
        auth: {
          ...providerAuth({
            status: error._tag === "CnbNotSignedInError" ? "unauthenticated" : "unknown",
            host: targetHost,
            detail: error.message,
          }),
          ...(accounts.length > 0 ? { accounts } : {}),
        },
      });
    }

    const credential = credentialResult.success;
    const answer = yield* verifyUser(targetHost);
    if (Result.isSuccess(answer)) {
      const username = answer.success.username;
      const detail =
        credential.source === "settings"
          ? "Using the token saved in Settings; it overrides CNB_TOKEN and the cnb login."
          : credential.source === "env"
            ? `Using ${CnbCredentials.hostEnvVarName(targetHost)} / CNB_TOKEN from the server environment.`
            : undefined;
      const envVar =
        credential.source === "env"
          ? environment[CnbCredentials.hostEnvVarName(targetHost)]?.trim()
            ? CnbCredentials.hostEnvVarName(targetHost)
            : "CNB_TOKEN"
          : undefined;
      return item({
        available: true,
        auth: {
          ...providerAuth({
            status: "authenticated",
            host: targetHost,
            account: username,
            detail,
          }),
          accounts: mergeDisabledAccounts([
            {
              host: targetHost,
              account: username,
              active: true,
              authenticated: true,
              ...(envVar === undefined ? {} : { environmentVariable: envVar }),
            },
          ]),
        },
      });
    }

    if (answer.failure.reason === "unauthenticated") {
      const accounts = mergeDisabledAccounts([]);
      return item({
        available: true,
        auth: {
          ...providerAuth({
            status: "unauthenticated",
            host: targetHost,
            detail:
              credential.source === "settings"
                ? "CNB refused the token saved in Settings. Replace or remove it in Settings."
                : credential.source === "env"
                  ? "CNB refused the token in CNB_TOKEN. Replace or unset it."
                  : `CNB refused the cnb login. Run \`${LOGIN}\` again.`,
          }),
          ...(accounts.length > 0 ? { accounts } : {}),
        },
      });
    }

    const accounts = mergeDisabledAccounts([]);
    return item({
      available: true,
      auth: {
        ...providerAuth({
          status: "unknown",
          host: targetHost,
          detail: `Could not verify ${targetHost}: ${answer.failure.detail}`,
        }),
        ...(accounts.length > 0 ? { accounts } : {}),
      },
    });
  });

  return {
    type: "managed-cli",
    kind: CnbClient.definition.kind,
    label: LABEL,
    installHint: INSTALL_HINT,
    probe,
    refineUnknownRemote: ({ context }) =>
      credentials.configuredHosts().pipe(
        Effect.map((hosts) => {
          const remoteHost = parseGitRemoteHost(context.remoteUrl)?.host;
          return remoteHost !== undefined && hosts.includes(remoteHost)
            ? {
                kind: CnbClient.definition.kind,
                name: "CNB Self-Hosted",
                baseUrl: context.provider.baseUrl,
              }
            : null;
        }),
      ),
  } satisfies SourceControlManagedCliDiscoverySpec;
});

interface Target {
  readonly host: string;
  readonly repository: string;
}

const cloneUrls = (target: Target, webUrl?: string) => {
  const base =
    webUrl?.trim().replace(/\/+$/u, "") || Hosts.webRepositoryUrl(target.host, target.repository);
  const url = `${base}.git`;
  const normalizedHost = Hosts.normalizeCnbHost(target.host) || HOST;
  const sshUrl = normalizedHost.includes(":")
    ? `ssh://git@${normalizedHost}/${target.repository}.git`
    : `git@${normalizedHost}:${target.repository}.git`;
  return { nameWithOwner: target.repository, url, sshUrl };
};

export const make = Effect.gen(function* () {
  const api = yield* CnbApi.CnbApi;
  const host = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;

  const error = (operation: string, cwd: string, detail: string, cause?: unknown) =>
    new SourceControlProviderError({
      provider: CnbClient.definition.kind,
      operation,
      cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const read = <A>(
    operation: string,
    cwd: string,
    request: Omit<CnbApi.CnbApiRequest, "operation">,
    decode: (raw: string) => Effect.Effect<A, Schema.SchemaError>,
  ) =>
    api.request({ ...request, operation }).pipe(
      Effect.mapError((cause) => error(operation, cwd, cause.detail, cause)),
      Effect.flatMap((raw) =>
        decode(raw).pipe(
          Effect.mapError((cause) =>
            error(operation, cwd, "CNB returned an unreadable response.", cause),
          ),
        ),
      ),
    );

  const resolveTarget = Effect.fn("CnbSourceControlProvider.resolveTarget")(function* (
    operation: string,
    input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly repository?: string;
      readonly host?: string;
    },
  ) {
    const named = input.repository === undefined ? null : Hosts.parseCnbRemote(input.repository);
    if (named) return named;
    if (input.repository !== undefined) {
      const repository = Hosts.cnbRepositoryPath(input.repository);
      if (repository !== null) {
        const targetHost = input.host ? Hosts.normalizeCnbHost(input.host) : HOST;
        return { host: targetHost || HOST, repository } satisfies Target;
      }
      return yield* error(
        operation,
        input.cwd,
        "A CNB repository is named group/repo or by its CNB URL.",
      );
    }
    const remoteUrl =
      input.context?.remoteUrl ??
      (yield* host.git.resolvePrimaryRemoteName(input.cwd).pipe(
        Effect.flatMap((remote) => host.git.readConfigValue(input.cwd, `remote.${remote}.url`)),
        Effect.mapError((cause) =>
          error(operation, input.cwd, "Could not read the CNB remote.", cause),
        ),
      ));
    const remote = remoteUrl ? Hosts.parseCnbRemote(remoteUrl) : null;
    if (remote) return remote;
    return yield* error(operation, input.cwd, "No CNB repository remote was found.");
  });

  const toChangeRequest = (
    target: Target,
    pull: Json.CnbPull | Json.CnbPullListItem,
    fallbackUpdatedAt?: string | null,
  ): ChangeRequest | null => {
    const number = Json.parseCnbNumber(pull.number);
    if (number === null) return null;
    const headRepo = pull.head.repo?.path?.trim() || target.repository;
    const baseRepo = pull.base.repo?.path?.trim() || target.repository;
    const crossRepository = headRepo.toLowerCase() !== baseRepo.toLowerCase();
    const closedAt = Json.normalizeOptionalIso(pull.closed_at);
    const state = Json.pullStateOf(pull);
    const updatedAtIso =
      Json.normalizeOptionalIso(pull.updated_at ?? pull.last_acted_at) ??
      (fallbackUpdatedAt ? Json.normalizeOptionalIso(fallbackUpdatedAt) : null) ??
      closedAt ??
      Json.normalizeIso(pull.created_at);

    return {
      provider: CnbClient.definition.kind,
      number,
      title: pull.title.trim() || `#${number}`,
      url: Json.pullUrl(target.host, target.repository, number),
      baseRefName: Json.branchNameOf(pull.base.ref),
      headRefName: Json.branchNameOf(pull.head.ref),
      ...(pull.head.sha ? { headSha: pull.head.sha } : {}),
      state,
      ...(pull.is_wip === true ? { isDraft: true } : {}),
      ...(closedAt !== null ? { closedAt } : {}),
      ...(state === "merged" ? { mergedAt: closedAt } : { mergedAt: null }),
      updatedAt: Option.some(DateTime.makeUnsafe(updatedAtIso)),
      isCrossRepository: crossRepository,
      headRepositoryNameWithOwner: headRepo,
      headRepositoryOwnerLogin: headRepo.split("/")[0] ?? null,
    };
  };

  const getPull = Effect.fn("CnbSourceControlProvider.getPull")(function* (input: {
    readonly cwd: string;
    readonly context?: SourceControlProvider.SourceControlProviderContext;
    readonly reference: string;
  }) {
    const trimmed = input.reference.trim();
    const link = CnbClient.parsePullRequestUrl(trimmed);
    const parsedLinkPath = link
      ? Hosts.cnbRepositoryPath(URL.parse(link.repositoryUrl)?.pathname ?? "")
      : null;
    const target: Target = link
      ? {
          host: link.authority ?? link.host,
          repository: parsedLinkPath ?? link.repository,
        }
      : yield* resolveTarget("getChangeRequest", input);
    const number = link ? link.number : Number(/^#?([1-9]\d*)$/u.exec(trimmed)?.[1]);
    if (!Number.isSafeInteger(number) || number < 1) {
      return yield* error(
        "getChangeRequest",
        input.cwd,
        "A CNB pull request is a number or a CNB pull request URL.",
      );
    }
    const encodedRepo = Hosts.encodeCnbRepositoryPath(target.repository);
    const [pull, batch] = yield* Effect.all(
      [
        read(
          "getChangeRequest",
          input.cwd,
          { host: target.host, path: `/${encodedRepo}/-/pulls/${number}` },
          decodePull,
        ),
        read(
          "getChangeRequest",
          input.cwd,
          { host: target.host, path: `/${encodedRepo}/-/pull-in-batch?n=${number}` },
          decodePullList,
        ).pipe(Effect.orElseSucceed(() => [])),
      ],
      { concurrency: 2 },
    );
    const batchRow = batch[0];
    const changeRequest = toChangeRequest(
      target,
      pull,
      batchRow?.updated_at ?? batchRow?.last_acted_at ?? batchRow?.created_at,
    );
    if (changeRequest === null) {
      return yield* error("getChangeRequest", input.cwd, "CNB returned an invalid pull request.");
    }
    return changeRequest;
  });

  return SourceControlProvider.SourceControlProvider.of({
    kind: CnbClient.definition.kind,
    repositoryNameFromRemoteUrl: (url) => Hosts.parseCnbRemote(url)?.repository ?? null,
    getChangeRequest: getPull,

    resolveLink: ({ url }) => {
      // Automatic enrichment must not send ambient credentials to arbitrary hosts from message text.
      if (url.hostname.toLowerCase() !== HOST) return undefined;
      const match = /^\/([^/]+(?:\/[^/]+)+?)\/-\/(pulls|issues)\/([1-9]\d*)(?:\/.*)?$/u.exec(
        url.pathname,
      );
      if (!match) return undefined;
      const repository = Hosts.cnbRepositoryPath(match[1]!);
      if (repository === null) return undefined;
      const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);
      const resource = match[2]!;
      const number = match[3]!;
      if (resource === "pulls") {
        return read(
          "resolveLink",
          "",
          { host: HOST, path: `/${encodedRepo}/-/pulls/${number}` },
          decodePull,
        ).pipe(
          Effect.map((pull) => ({
            title: pull.title,
            body: pull.body ?? null,
          })),
        );
      }
      return read(
        "resolveLink",
        "",
        { host: HOST, path: `/${encodedRepo}/-/issues/${number}` },
        decodeIssue,
      ).pipe(
        Effect.map((issue) => ({
          title: issue.title,
          body: issue.body ?? null,
        })),
      );
    },

    listChangeRequests: Effect.fn("CnbSourceControlProvider.listChangeRequests")(function* (input) {
      const target = yield* resolveTarget("listChangeRequests", input);
      const source = SourceControlProvider.sourceControlRefFromInput(input);
      const branch = SourceControlProvider.sourceBranch(input);
      const limit = input.limit ?? 20;
      const encodedRepo = Hosts.encodeCnbRepositoryPath(target.repository);
      const apiState = input.state === "merged" ? "closed" : input.state;
      const matched: Array<ChangeRequest> = [];

      for (let page = 1; page <= LIST_MAX_PAGES && matched.length < limit; page += 1) {
        const query = new URLSearchParams({
          state: apiState,
          order_by: "-updated_at",
          page: String(page),
          page_size: String(LIST_PAGE_SIZE),
        });
        const rows = yield* read(
          "listChangeRequests",
          input.cwd,
          { host: target.host, path: `/${encodedRepo}/-/pulls?${query}` },
          decodePullList,
        );
        for (const row of rows) {
          const item = toChangeRequest(target, row);
          if (item === null) continue;
          if (item.headRefName !== branch) continue;
          if (input.state !== "all" && item.state !== input.state) continue;
          if (
            source?.repository &&
            item.headRepositoryNameWithOwner?.toLowerCase() !== source.repository.toLowerCase()
          ) {
            continue;
          }
          if (
            source?.owner &&
            item.headRepositoryOwnerLogin?.toLowerCase() !== source.owner.toLowerCase()
          ) {
            continue;
          }
          matched.push(item);
          if (matched.length >= limit) break;
        }
        if (rows.length < LIST_PAGE_SIZE) break;
      }

      return matched;
    }),

    createsDraftChangeRequests: false,

    createChangeRequest: Effect.fn("CnbSourceControlProvider.createChangeRequest")(
      function* (input) {
        const target = yield* resolveTarget("createChangeRequest", {
          ...input,
          ...(input.target?.repository ? { repository: input.target.repository } : {}),
        });
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const body = yield* fileSystem
          .readFileString(input.bodyFile)
          .pipe(
            Effect.mapError((cause) =>
              error(
                "createChangeRequest",
                input.cwd,
                "Could not read the pull request description.",
                cause,
              ),
            ),
          );
        const encodedRepo = Hosts.encodeCnbRepositoryPath(target.repository);
        const headRepo =
          source?.repository && source.repository.toLowerCase() !== target.repository.toLowerCase()
            ? source.repository
            : undefined;
        yield* api
          .request({
            host: target.host,
            operation: "createChangeRequest",
            method: "POST",
            path: `/${encodedRepo}/-/pulls`,
            body: {
              title: input.title,
              head: SourceControlProvider.sourceBranch(input),
              base: input.target?.refName ?? input.baseRefName,
              body,
              ...(headRepo === undefined ? {} : { head_repo: headRepo }),
            },
          })
          .pipe(
            Effect.mapError((cause) =>
              error("createChangeRequest", input.cwd, cause.detail, cause),
            ),
          );
      },
    ),

    getRepositoryCloneUrls: Effect.fn("CnbSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const target = yield* resolveTarget("getRepositoryCloneUrls", input);
        const encodedRepo = Hosts.encodeCnbRepositoryPath(target.repository);
        const repository = yield* read(
          "getRepositoryCloneUrls",
          input.cwd,
          { host: target.host, path: `/${encodedRepo}` },
          decodeRepository,
        );
        return cloneUrls(
          { host: target.host, repository: repository.path },
          repository.web_url ?? undefined,
        );
      },
    ),

    createRepository: Effect.fn("CnbSourceControlProvider.createRepository")(function* (input) {
      const target = yield* resolveTarget("createRepository", input);
      const segments = target.repository.split("/");
      const groupSlug = segments.slice(0, -1).join("/");
      const name = segments.at(-1)!;
      yield* api
        .request({
          host: target.host,
          operation: "createRepository",
          method: "POST",
          path: `/${Hosts.encodeCnbRepositoryPath(groupSlug)}/-/repos`,
          body: { name, visibility: input.visibility },
        })
        .pipe(
          Effect.mapError((cause) => error("createRepository", input.cwd, cause.detail, cause)),
        );
      const fetched = yield* read(
        "createRepository",
        input.cwd,
        { host: target.host, path: `/${Hosts.encodeCnbRepositoryPath(target.repository)}` },
        decodeRepository,
      ).pipe(Effect.orElseSucceed(() => null));
      return fetched
        ? cloneUrls({ host: target.host, repository: fetched.path }, fetched.web_url ?? undefined)
        : cloneUrls(target);
    }),

    getDefaultBranch: Effect.fn("CnbSourceControlProvider.getDefaultBranch")(function* (input) {
      const target = yield* resolveTarget("getDefaultBranch", input);
      const encodedRepo = Hosts.encodeCnbRepositoryPath(target.repository);
      const head = yield* read(
        "getDefaultBranch",
        input.cwd,
        { host: target.host, path: `/${encodedRepo}/-/git/head` },
        decodeHeadRef,
      );
      return head.name.trim() || null;
    }),

    checkoutChangeRequest: Effect.fn("CnbSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const pull = yield* getPull(input);
        const target = yield* resolveTarget("checkoutChangeRequest", input).pipe(
          Effect.orElseSucceed(() => null),
        );
        const pullUrl = URL.parse(pull.url);
        const pullHost = pullUrl?.host.toLowerCase() ?? target?.host ?? HOST;
        const pullRepository = Hosts.cnbRepositoryPath(
          pullUrl?.pathname.split("/-/pulls/")[0] ?? "",
        );
        const git = host.git;
        yield* Effect.gen(function* () {
          const remoteName =
            input.context &&
            target !== null &&
            pullRepository !== null &&
            target.repository.toLowerCase() === pullRepository.toLowerCase()
              ? input.context.remoteName
              : yield* git.ensureRemote({
                  cwd: input.cwd,
                  preferredName: "cnb",
                  url: `${Hosts.webRepositoryUrl(pullHost, pullRepository ?? "")}.git`,
                });
          const operation = "CnbSourceControlProvider.checkoutChangeRequest";
          const branches = yield* git.listLocalBranchNames(input.cwd);
          if (!pull.isCrossRepository) {
            const localBranch = pull.headRefName;
            const remoteBranch = {
              cwd: input.cwd,
              remoteName,
              remoteBranch: localBranch,
            };
            if (input.force !== true && !branches.includes(localBranch)) {
              yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch });
            } else {
              yield* git.fetchRemoteTrackingBranch(remoteBranch);
            }
            if (input.force === true) {
              yield* git.execute({
                operation,
                cwd: input.cwd,
                args: [
                  "checkout",
                  "--no-track",
                  "-B",
                  localBranch,
                  `refs/remotes/${remoteBranch.remoteName}/${localBranch}`,
                  "--",
                ],
              });
            }
            yield* git.setBranchUpstream({ ...remoteBranch, branch: localBranch });
            yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
            return;
          }

          const localBranch = `pr-${pull.number}`;
          const tracking = `refs/remotes/${remoteName}/pull/${pull.number}`;
          yield* git.execute({
            operation,
            cwd: input.cwd,
            args: ["fetch", "--no-tags", remoteName, `+refs/pull/${pull.number}/head:${tracking}`],
          });
          const exists = branches.includes(localBranch);
          const ownerKey = `branch.${localBranch}.t3CnbPull`;
          const owner = `${pullRepository ?? ""}#${pull.number}`;
          if (exists && input.force !== true) {
            const recorded = yield* git
              .readConfigValue(input.cwd, ownerKey)
              .pipe(Effect.orElseSucceed(() => null));
            const behind =
              recorded === owner &&
              (yield* git
                .execute({
                  operation,
                  cwd: input.cwd,
                  args: ["merge-base", "--is-ancestor", `refs/heads/${localBranch}`, tracking],
                })
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                ));
            if (!behind) {
              return yield* error(
                "checkoutChangeRequest",
                input.cwd,
                recorded === owner
                  ? `Local branch ${localBranch} has commits pull request #${pull.number} does not. Rename it, or check out with force to replace it.`
                  : `Local branch ${localBranch} was not made for pull request #${pull.number}. Rename it, or check out with force to replace it.`,
              );
            }
          }
          if (exists) {
            yield* git.execute({
              operation,
              cwd: input.cwd,
              args: ["checkout", "--no-track", "-B", localBranch, tracking, "--"],
            });
          } else {
            yield* git.createBranch({ cwd: input.cwd, branch: localBranch, startPoint: tracking });
          }
          yield* git.writeConfigValue({ cwd: input.cwd, key: ownerKey, value: owner });
          yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
        }).pipe(
          Effect.catchTags({
            SourceControlProviderError: (cause) => Effect.fail(cause),
            GitCommandError: (cause) =>
              Effect.fail(
                error(
                  "checkoutChangeRequest",
                  input.cwd,
                  "Could not check out the CNB pull request.",
                  cause,
                ),
              ),
          }),
        );
      },
    ),
  });
});
