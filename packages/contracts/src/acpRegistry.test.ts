import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  AcpRegistryManagedBinaryUninstallInput,
  AcpRegistryManagedBinaryUninstallResult,
  isColoredProviderIconUrl,
  isSvgIconPayload,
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
        "https://cdn.agentclientprotocol.com/registry/icons/gemini.png",
      ),
    ).toBe("https://cdn.agentclientprotocol.com/registry/icons/gemini.png");
    expect(
      resolveOfficialAcpRegistryIconUrl("http://cdn.agentclientprotocol.com/icon.png"),
    ).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl("https://cdn.agentclientprotocol.com:8443/icon.png"),
    ).toBeNull();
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

  it("detects SVG icon bytes even when served with a generic content type", () => {
    const encoder = new TextEncoder();
    expect(isSvgIconPayload("image/svg+xml", encoder.encode("not sniffed"))).toBe(true);
    expect(
      isSvgIconPayload("application/octet-stream", encoder.encode("<svg viewBox='0 0 1 1'/>")),
    ).toBe(true);
    expect(
      isSvgIconPayload(
        "",
        encoder.encode(
          '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>',
        ),
      ),
    ).toBe(true);
    expect(isSvgIconPayload("application/octet-stream", encoder.encode("\uFEFF  <svg>"))).toBe(
      true,
    );
    expect(
      isSvgIconPayload(
        "image/png",
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    ).toBe(false);
    expect(
      isSvgIconPayload(
        "application/octet-stream",
        encoder.encode("<html><body>hello</body></html>"),
      ),
    ).toBe(false);
  });
});
