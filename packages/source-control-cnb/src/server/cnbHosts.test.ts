import { describe, expect, it } from "vite-plus/test";

import {
  apiOriginForHost,
  cnbRepositoryPath,
  encodeCnbRepositoryPath,
  isApiEndpointForHost,
  normalizeCnbHost,
  parseCnbRemote,
  webRepositoryUrl,
} from "./cnbHosts.ts";

describe("cnbHosts", () => {
  it("normalizes hosts with or without schemes and paths", () => {
    expect(normalizeCnbHost("CNB.COOL")).toBe("cnb.cool");
    expect(normalizeCnbHost("https://cnb.cool/org/repo")).toBe("cnb.cool");
    expect(normalizeCnbHost("https://code.cnb.example:8443/team")).toBe("code.cnb.example:8443");
  });

  it("validates nested repository paths and rejects invalid segments", () => {
    expect(cnbRepositoryPath("/Org/Sub/Repo.git/")).toBe("Org/Sub/Repo");
    expect(cnbRepositoryPath("org/repo")).toBe("org/repo");
    expect(cnbRepositoryPath("single")).toBeNull();
    expect(cnbRepositoryPath("org/-/pulls/1")).toBeNull();
    expect(cnbRepositoryPath("org/../repo")).toBeNull();
    expect(encodeCnbRepositoryPath("Org/Sub Group/Repo")).toBe("Org/Sub%20Group/Repo");
  });

  it("parses HTTPS, SSH, and SCP CNB remotes while preserving case", () => {
    expect(parseCnbRemote("https://cnb.cool/Org/Sub/Repo")).toEqual({
      host: "cnb.cool",
      repository: "Org/Sub/Repo",
    });
    expect(parseCnbRemote("https://cnb:secret@cnb.cool/Org/Repo.git")).toEqual({
      host: "cnb.cool",
      repository: "Org/Repo",
    });
    expect(parseCnbRemote("git@cnb.cool:Org/Sub/Repo.git")).toEqual({
      host: "cnb.cool",
      repository: "Org/Sub/Repo",
    });
    expect(parseCnbRemote("ssh://git@git.cnb.test:2222/Org/Repo.git")).toEqual({
      host: "git.cnb.test",
      repository: "Org/Repo",
    });
    expect(parseCnbRemote("https://cnb.cool/Org/Repo/-/pulls/1")).toBeNull();
    expect(parseCnbRemote("/local/repo")).toBeNull();
  });

  it("resolves API origins from login_host, CNB_API_ENDPOINT, or api.<host>", () => {
    expect(apiOriginForHost("cnb.cool", {})).toBe("https://api.cnb.cool");
    expect(apiOriginForHost("git.cnb.example", {})).toBe("https://api.git.cnb.example");
    expect(apiOriginForHost("cnb.cool", { CNB_API_ENDPOINT: "https://api.cnb.build" })).toBe(
      "https://api.cnb.build",
    );
    expect(apiOriginForHost("git.cnb.example", { CNB_API_ENDPOINT: "https://api.cnb.build" })).toBe(
      "https://api.git.cnb.example",
    );
    expect(
      apiOriginForHost(
        "git.cnb.example",
        { CNB_API_ENDPOINT: "https://api.cnb.build" },
        "https://cnb-api.internal:8443",
      ),
    ).toBe("https://cnb-api.internal:8443");
    expect(isApiEndpointForHost("cnb.cool", "https://api.cnb.cool")).toBe(true);
    expect(webRepositoryUrl("CNB.COOL", "org/sub/repo")).toBe("https://cnb.cool/org/sub/repo");
  });
});
