import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  hostCredentialSettingsFields,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  remoteWebOrigin,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";

import { icon } from "./icon.ts";

export const CNB_PUBLIC_HOST = "cnb.cool";

const CHANGE_REQUEST_PATH = /^\/([^/]+(?:\/[^/]+)+?)\/-\/pulls\/(\d+)(?:\/|$)/u;
const ISSUE_PATH = /^\/([^/]+(?:\/[^/]+)+?)\/-\/issues\/(\d+)(?:\/|$)/u;
const COMMIT_PATH = /^\/([^/]+(?:\/[^/]+)+?)\/-\/commit\/([0-9a-f]+)\/?$/iu;
const REPOSITORY_PAGE_PATH = /^\/([^/]+(?:\/[^/]+)+?)\/-\//u;
const CHANGE_REQUEST_REFERENCE =
  /^https?:\/\/[^/?#\s]+\/[^/?#\s]+(?:\/[^/?#\s]+)+\/-\/pulls\/(\d+)(?:[/?#].*)?$/i;

const KIND = SourceControlProviderKind.make("cnb");

export function isCnbHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === CNB_PUBLIC_HOST || (host.split(".").includes("cnb") && !host.startsWith("api."));
}

function isRepositoryPath(repository: string): boolean {
  const segments = repository.split("/");
  return (
    segments.length >= 2 &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        segment !== "-" &&
        !/[/?#\s]/u.test(segment),
    )
  );
}

export const settings = makeProviderSettingsSchema(hostCredentialSettingsFields);
export type CnbSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "CNB",
  pickerLabel: "CNB",
  icon,
  searchKeywords: ["cnb", "cnb.cool", "cloud native build"],
  credentials: {
    cliName: "cnb",
    cliLabel: "CNB CLI",
    loginCommand: "cnb login",
    tokenEnvVar: "CNB_TOKEN",
    tokenAccess: "read and write access to repositories, pull requests, issues, and builds",
    newTokenUrl: (host) => `https://${host}/profile/token`,
  },
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "group/repo",
  publicHost: CNB_PUBLIC_HOST,
  publishDescription: CNB_PUBLIC_HOST,
  publishHost: (signedInHost) => signedInHost ?? CNB_PUBLIC_HOST,
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) => {
    if (!Number.isSafeInteger(number) || number < 1) return null;
    if (webUrl) return changeRequestUrlBelow(webUrl, `-/pulls/${number}`);
    if (!isRepositoryPath(repository)) return null;
    try {
      return new URL(
        `/${repository}/-/pulls/${number}`,
        remoteWebOrigin(host, remoteUrl),
      ).toString();
    } catch {
      return null;
    }
  },
  parseChangeRequestUrl: (url) => {
    const link = parseChangeRequestPath(url, CHANGE_REQUEST_PATH);
    return link === null ? null : url.port ? { ...link, authority: url.host.toLowerCase() } : link;
  },
  // `/-/issues/` and `/-/commit/` also appear on GitLab, so only claim them on CNB hosts or known projects.
  parseIssueUrl: (url, known) =>
    known || isCnbHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  commitUrl: (input) => buildCommitUrl(input, "-/commit"),
  parseCommitUrl: (url, known) =>
    known || isCnbHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null,
  repositoryUrlFromPage: (url, known) =>
    known || isCnbHost(url.hostname) ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH) : null,
  changeRequestUrlFromReferenceAutolink: (url) =>
    CHANGE_REQUEST_PATH.test(url.pathname) ? url.toString() : null,
  changeRequestActions: new Set(["merge", "close", "reopen", "delete-branch"] as const),
  checkoutCommand: ({ number, repositoryUrl }) =>
    repositoryUrl
      ? `git fetch '${repositoryUrl.replaceAll("'", "'\\''")}' refs/pull/${number}/head && git checkout -B pr-${number} FETCH_HEAD`
      : null,
  changeRequestCloseCommand:
    /\bcnb\s+pulls\s+merge-pull\b|\bcnb\s+pulls\s+patch-pull\b[^\n;&|]*--state(?:=|\s+)closed\b/u,
  changeRequestCreateCommand: /\bcnb\s+pulls\s+post-pull\b/u,
  authorProfileUrl: ({ login, isBot }, repositoryUrl) => {
    if (isBot === true || !login) return null;
    try {
      return new URL(`/u/${encodeURIComponent(login)}`, repositoryUrl).toString();
    } catch {
      return null;
    }
  },
  hardLineBreaks: true,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (url) => CHANGE_REQUEST_REFERENCE.test(url),
  checkoutChangeRequestHost: (identity) => projectChangeRequestHost(identity, KIND),
  changeRequestHeadRef: (number) => `refs/pull/${number}/head`,
  recognizeRemote: ({ host, hostname }) =>
    isCnbHost(hostname)
      ? {
          kind: KIND,
          name: hostname === CNB_PUBLIC_HOST ? "CNB" : "CNB Self-Hosted",
          baseUrl: `https://${host}`,
        }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  settings,
});

export function parsePullRequestUrl(value: string) {
  try {
    return definition.parseChangeRequestUrl(new URL(value));
  } catch {
    return null;
  }
}
