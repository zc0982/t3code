import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  isColoredProviderIconUrl,
  normalizeProviderIconUrl,
  officialAcpRegistryIconUrlForAgentId,
  resolveOfficialAcpRegistryIconUrl,
  resolveProviderIconUrl,
} from "./acpRegistry.ts";

const decodeUninstallInput = Schema.decodeUnknownSync(AcpRegistryManagedBinaryUninstallInput);
const decodeUninstallResult = Schema.decodeUnknownSync(AcpRegistryManagedBinaryUninstallResult);

describe("ACP Registry contracts", () => {
  it("accepts only official Registry icon URLs and safe agent IDs", () => {
    expect(officialAcpRegistryIconUrlForAgentId("antigravity-acp")).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/antigravity-acp.svg",
    );
    expect(officialAcpRegistryIconUrlForAgentId("../antigravity-acp")).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl(
        "https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg",
      ),
    ).toBe("https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg");
    expect(
      resolveOfficialAcpRegistryIconUrl(
        "https://cdn.agentclientprotocol.com.evil/registry/v1/latest/pi-acp.svg",
      ),
    ).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl(
        "https://user@cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg",
      ),
    ).toBeNull();
  });

  it("decodes managed binary uninstall payloads and rejects unsafe agent IDs", () => {
    expect(decodeUninstallInput({ agentId: "  example-agent  " })).toEqual({
      agentId: "example-agent",
    });
    expect(decodeUninstallResult({ agentId: "example-agent", removed: false })).toEqual({
      agentId: "example-agent",
      removed: false,
    });
    expect(() => decodeUninstallInput({ agentId: "../example-agent" })).toThrow();
  });

  it("normalizes custom HTTPS icon URLs and keeps registry icons monochrome", () => {
    const custom = "https://omp.sh/favicon.svg";
    expect(normalizeProviderIconUrl(`  ${custom}  `)).toBe(custom);
    expect(normalizeProviderIconUrl("https://user:secret@example.com/icon.png")).toBeNull();
    expect(normalizeProviderIconUrl("http://example.com/icon.png")).toBeNull();
    expect(normalizeProviderIconUrl(`https://example.com/${"a".repeat(2048)}.png`)).toBeNull();
    expect(normalizeProviderIconUrl(`https://example.com/${"图".repeat(600)}`)).toBeNull();
    expect(normalizeProviderIconUrl(`https://example.com/${"a".repeat(2028)}`)).toHaveLength(2048);
    expect(normalizeProviderIconUrl(`https://example.com/${"a".repeat(2029)}`)).toBeNull();
    expect(resolveProviderIconUrl(custom)).toBe(custom);
    expect(isColoredProviderIconUrl(custom)).toBe(true);
    expect(
      isColoredProviderIconUrl("https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg"),
    ).toBe(false);
    expect(isColoredProviderIconUrl("http://example.com/icon.png")).toBe(false);
  });
});
