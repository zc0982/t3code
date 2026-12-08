import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const { handleMock, netFetchMock, onBeforeRequestMock, unhandleMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  netFetchMock: vi.fn(),
  onBeforeRequestMock: vi.fn(),
  unhandleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  net: { fetch: netFetchMock },
  protocol: { handle: handleMock, unhandle: unhandleMock },
  session: { defaultSession: { webRequest: { onBeforeRequest: onBeforeRequestMock } } },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

function matchesChromiumUrlPattern(pattern: string, targetUrl: string): boolean {
  const match = /^(\*|http|https|ws|wss):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!match) {
    throw new Error(`Unsupported test URLPattern: ${pattern}`);
  }
  const [, schemePattern, hostPattern, pathPattern] = match;
  const parsed = new URL(targetUrl);
  const scheme = parsed.protocol.slice(0, -1);
  // Chromium's `*://` matches only http and https, never ws or wss.
  const schemeMatches =
    schemePattern === "*" ? scheme === "http" || scheme === "https" : scheme === schemePattern;
  if (!schemeMatches) {
    return false;
  }
  const hostMatches = hostPattern!.startsWith("*.")
    ? parsed.hostname === hostPattern!.slice(2) ||
      parsed.hostname.endsWith(`.${hostPattern!.slice(2)}`)
    : parsed.hostname === hostPattern;
  if (!hostMatches) {
    return false;
  }
  const regex = new RegExp(
    `^${pathPattern!.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`,
  );
  return regex.test(`${parsed.pathname}${parsed.search}`);
}

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

describe("ElectronProtocol", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    onBeforeRequestMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect("serves the bundled client from disk without a backend", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      yield* fileSystem.writeFileString(`${directory}/app.js`, "export default 1;");
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "t3code",
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      });
      const request = (pathname: string, init?: RequestInit) =>
        Effect.promise(() => handler!(new Request(`t3code://app${pathname}`, init)));

      const page = yield* request("/settings/connections");
      assert.equal(yield* Effect.promise(() => page.text()), "<html>app</html>");
      assert.include(page.headers.get("content-security-policy") ?? "", "default-src 'self'");
      const dottedRoute = yield* request("/environment/thread.with.dots", {
        headers: { accept: "text/html" },
      });
      assert.equal(yield* Effect.promise(() => dottedRoute.text()), "<html>app</html>");

      const script = yield* request("/app.js?v=1");
      assert.equal(yield* Effect.promise(() => script.text()), "export default 1;");
      assert.include(script.headers.get("content-type") ?? "", "javascript");

      assert.equal((yield* request("/missing.js")).status, 404);
      assert.equal((yield* request("/%2e%2e%2fsecret.txt")).status, 404);
      assert.equal((yield* request("/%invalid")).status, 400);
      assert.equal((yield* request("/", { method: "POST" })).status, 405);
      assert.equal(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );

  it.effect("proxies the stable renderer origin to the current app server", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValue(new Response("ok"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code-dev",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            clerkFrontendApiHostname: "clerk.t3.codes",
          });
          assert.isDefined(handler);

          const response = yield* Effect.promise(() =>
            handler!(
              new Request("t3code-dev://app/api/health?verbose=1", {
                headers: {
                  accept: "application/json",
                  origin: "t3code-dev://app",
                  referer: "t3code-dev://app/",
                  "sec-fetch-site": "same-origin",
                },
              }),
            ),
          );
          assert.equal(yield* Effect.promise(() => response.text()), "ok");
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://clerk.t3.codes https://challenges.cloudflare.com",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "connect-src 'self' blob: http: https: ws: wss:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "img-src 'self' t3code-dev: blob: data: http: https:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "font-src 'self' t3code-dev: data:",
          );
        }),
      );

      assert.deepEqual(
        handleMock.mock.calls.map((call) => call[0]),
        ["t3code-dev"],
      );
      assert.equal(netFetchMock.mock.calls[0]?.[0], "http://127.0.0.1:3773/api/health?verbose=1");
      const forwardedHeaders = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
      assert.equal(forwardedHeaders.get("accept"), "application/json");
      assert.isNull(forwardedHeaders.get("origin"));
      assert.isNull(forwardedHeaders.get("referer"));
      assert.isNull(forwardedHeaders.get("sec-fetch-site"));
      assert.deepEqual(unhandleMock.mock.calls, [["t3code-dev"]]);
    }).pipe(Effect.provide(layerProtocol)),
  );

  it.effect("installs and cleans up the default-session telemetry request blocker", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            clerkFrontendApiHostname: undefined,
          });
          assert.equal(onBeforeRequestMock.mock.calls.length, 1);
          const [filter, listener] = onBeforeRequestMock.mock.calls[0] ?? [];
          const patterns: ReadonlyArray<string> = filter?.urls ?? [];
          const isBlocked = (url: string) =>
            patterns.some((pattern) => matchesChromiumUrlPattern(pattern, url));

          for (const scheme of ["http", "https", "ws", "wss"] as const) {
            for (const url of [
              `${scheme}://posthog.com/e/`,
              `${scheme}://us.i.posthog.com/batch/`,
              `${scheme}://ingest.t3.codes/i/v0/e/`,
              `${scheme}://axiom.co/v1/traces`,
              `${scheme}://api.axiom.co/v1/ingest`,
              `${scheme}://clerk-telemetry.com/v1/event`,
              `${scheme}://sub.clerk-telemetry.com/v1/event`,
            ]) {
              assert.isTrue(isBlocked(url), `expected telemetry URL to be blocked: ${url}`);
            }
          }

          for (const url of [
            "https://clerk.t3.codes/v1/client",
            "wss://clerk.t3.codes/ws",
            "https://api.github.com/repos/pingdotgg/t3code",
            "https://evilposthog.com/e/",
            "https://notaxiom.co/v1/traces",
            "https://my-clerk-telemetry.com/v1/event",
            "https://sub.ingest.t3.codes/",
            "http://127.0.0.1:3773/api/observability/v1/traces",
            "ws://127.0.0.1:3773/ws",
          ]) {
            assert.isFalse(isBlocked(url), `expected non-telemetry URL to be allowed: ${url}`);
          }

          const callback = vi.fn();
          listener({ url: "wss://us.i.posthog.com/ws" }, callback);
          assert.deepEqual(callback.mock.calls, [[{ cancel: true }]]);
        }),
      );

      assert.deepEqual(onBeforeRequestMock.mock.calls[1], [null]);
    }).pipe(Effect.provide(layerProtocol)),
  );
});
