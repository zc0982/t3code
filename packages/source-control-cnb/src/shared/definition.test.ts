import { describe, expect, it } from "vite-plus/test";

import { definition, isCnbHost, parsePullRequestUrl } from "./definition.ts";

describe("cnb shared definition", () => {
  it("recognizes public and self-hosted CNB hosts without claiming api subdomains", () => {
    expect(isCnbHost("cnb.cool")).toBe(true);
    expect(isCnbHost("CNB.COOL")).toBe(true);
    expect(isCnbHost("git.cnb.example")).toBe(true);
    expect(isCnbHost("cnb.corp.test")).toBe(true);
    expect(isCnbHost("api.cnb.cool")).toBe(false);
    expect(isCnbHost("api.cnb.build")).toBe(false);
    expect(isCnbHost("gitlab.com")).toBe(false);
  });

  it("recognizes HTTPS and SSH CNB remotes", () => {
    expect(
      definition.recognizeRemote({
        remoteUrl: "https://cnb.cool/org/sub/repo",
        host: "cnb.cool",
        hostname: "cnb.cool",
      }),
    ).toEqual({
      kind: "cnb",
      name: "CNB",
      baseUrl: "https://cnb.cool",
    });
    expect(
      definition.recognizeRemote({
        remoteUrl: "git@git.cnb.internal:team/app.git",
        host: "git.cnb.internal",
        hostname: "git.cnb.internal",
      }),
    ).toEqual({
      kind: "cnb",
      name: "CNB Self-Hosted",
      baseUrl: "https://git.cnb.internal",
    });
    expect(
      definition.recognizeRemote({
        remoteUrl: "https://gitlab.com/team/app.git",
        host: "gitlab.com",
        hostname: "gitlab.com",
      }),
    ).toBeNull();
  });

  it("parses and builds pull request URLs for root and nested groups", () => {
    expect(parsePullRequestUrl("https://cnb.cool/Org/Sub/Repo/-/pulls/42/files")).toEqual({
      host: "cnb.cool",
      repository: "org/sub/repo",
      number: 42,
      repositoryUrl: "https://cnb.cool/Org/Sub/Repo",
    });
    expect(parsePullRequestUrl("https://code.example.test:8443/team/app/-/pulls/7")).toEqual({
      host: "code.example.test",
      authority: "code.example.test:8443",
      repository: "team/app",
      number: 7,
      repositoryUrl: "https://code.example.test:8443/team/app",
    });
    expect(
      definition.changeRequestUrl({
        host: "cnb.cool",
        repository: "org/sub/repo",
        number: 42,
      }),
    ).toBe("https://cnb.cool/org/sub/repo/-/pulls/42");
    expect(
      definition.changeRequestUrl({
        host: "cnb.cool",
        repository: "single",
        number: 42,
      }),
    ).toBeNull();
  });

  it("parses CNB issues, commits, and repository pages without interfering with GitLab", () => {
    expect(
      definition.parseIssueUrl?.(new URL("https://cnb.cool/Org/Sub/Repo/-/issues/19"), false),
    ).toEqual({
      host: "cnb.cool",
      scope: "org/sub/repo",
      key: "19",
    });
    expect(
      definition.parseIssueUrl?.(new URL("https://gitlab.com/org/repo/-/issues/19"), false),
    ).toBeNull();
    expect(
      definition.parseIssueUrl?.(new URL("https://code.example.test/org/repo/-/issues/19"), true),
    ).toEqual({
      host: "code.example.test",
      scope: "org/repo",
      key: "19",
    });

    const sha = "a".repeat(40);
    expect(
      definition.parseCommitUrl?.(new URL(`https://cnb.cool/org/sub/repo/-/commit/${sha}`), false),
    ).toEqual({
      host: "cnb.cool",
      repository: "org/sub/repo",
      sha,
    });
    expect(
      definition.parseCommitUrl?.(new URL(`https://gitlab.com/org/repo/-/commit/${sha}`), false),
    ).toBeNull();

    expect(
      definition.repositoryUrlFromPage?.(
        new URL("https://cnb.cool/org/sub/repo/-/tree/main/src"),
        false,
      ),
    ).toBe("https://cnb.cool/org/sub/repo");
    expect(
      definition.repositoryUrlFromPage?.(new URL("https://gitlab.com/org/repo/-/tree/main"), false),
    ).toBeNull();
  });

  it("builds author profile URLs under /u/<username> and safe checkout commands", () => {
    expect(
      definition.authorProfileUrl(
        { login: "Zhihang.Li", isBot: false },
        "https://cnb.cool/cnb/docs",
      ),
    ).toBe("https://cnb.cool/u/Zhihang.Li");
    expect(
      definition.authorProfileUrl({ login: "bot", isBot: true }, "https://cnb.cool/cnb/docs"),
    ).toBeNull();
    expect(
      definition.checkoutCommand({
        number: 12,
        headBranch: "feat/x",
        repositoryUrl: "https://cnb.cool/org/repo",
      }),
    ).toBe(
      "git fetch 'https://cnb.cool/org/repo' refs/pull/12/head && git checkout -B pr-12 FETCH_HEAD",
    );
  });
});
