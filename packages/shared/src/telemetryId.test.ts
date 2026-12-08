import { describe, expect, it } from "vite-plus/test";

import { hashTelemetryId } from "./telemetryId.ts";

describe("telemetry ids", () => {
  it("hashes an identifier into a 64-character lowercase hex digest", () => {
    const hashed = hashTelemetryId("user_connect");
    expect(hashed).not.toBe("user_connect");
    expect(hashed).toMatch(/^[0-9a-f]{64}$/u);
    expect(hashTelemetryId("user_connect")).toBe(hashed);
  });
});
