const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const releaseWorkflow = readFileSync(join(__dirname, "../workflows/release.yml"), "utf8");
const desktopWorkflow = readFileSync(join(__dirname, "../workflows/release-desktop.yml"), "utf8");

test("release workflows do not read or distribute Axiom relay tracing credentials", () => {
  for (const needle of [
    "Read production relay tracing config",
    "relay-client-tracing-config",
    "clientTracingToken",
    "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
  ]) {
    assert.equal(
      releaseWorkflow.includes(needle),
      false,
      `release.yml should not contain ${needle}`,
    );
    assert.equal(
      desktopWorkflow.includes(needle),
      false,
      `release-desktop.yml should not contain ${needle}`,
    );
  }
});
