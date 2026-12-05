import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import * as CnbApi from "./CnbApi.ts";
import * as CnbCredentials from "./CnbCredentials.ts";

function makeLayer(
  handler: (request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => {
    readonly status: number;
    readonly body: string;
    readonly headers?: Record<string, string>;
  },
  env: NodeJS.ProcessEnv = { CNB_TOKEN: "cnb_test_token" },
) {
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const reply = handler({
        url: request.url,
        method: request.method,
        headers: request.headers as Readonly<Record<string, string>>,
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(reply.body, {
          status: reply.status,
          ...(reply.headers === undefined ? {} : { headers: reply.headers }),
        }),
      );
    }),
  );
  const hostLayer = TestSourceControlHost.layer();
  const credsLayer = CnbCredentials.layer.pipe(
    Layer.provideMerge(hostLayer),
    Layer.provideMerge(FileSystem.layerNoop({})),
  );
  return CnbApi.layer.pipe(
    Layer.provideMerge(credsLayer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, env)),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home")),
    Layer.provideMerge(Layer.succeed(SpawnExecutableResolution, () => undefined)),
  );
}

describe("CnbApi", () => {
  it.effect("sends bearer token and CNB accept header and returns response headers", () => {
    const seen: Array<{ url: string; auth: string | undefined; accept: string | undefined }> = [];
    const layer = makeLayer((request) => {
      seen.push({
        url: request.url,
        auth: request.headers.authorization,
        accept: request.headers.accept,
      });
      return {
        status: 200,
        body: '{"username":"alice"}',
        headers: { "x-cnb-total": "12" },
      };
    });
    return Effect.gen(function* () {
      const api = yield* CnbApi.CnbApi;
      const res = yield* api.response({
        host: "cnb.cool",
        operation: "getUser",
        path: "/user",
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers["x-cnb-total"], "12");
      assert.strictEqual(res.text, '{"username":"alice"}');
      assert.deepStrictEqual(seen, [
        {
          url: "https://api.cnb.cool/user",
          auth: "Bearer cnb_test_token",
          accept: "application/vnd.cnb.api+json",
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps CNB WebError and rate limit headers and invalidates credentials on 401", () => {
    let calls = 0;
    const layer = makeLayer((request) => {
      calls += 1;
      if (request.url.endsWith("/rate-limited")) {
        return {
          status: 429,
          body: '{"errcode":429,"errmsg":"Too many requests"}',
          headers: { "retry-after": "30" },
        };
      }
      return {
        status: 401,
        body: '{"errcode":16,"errmsg":"The task will not run because the user is not logged in."}',
      };
    });
    return Effect.gen(function* () {
      const api = yield* CnbApi.CnbApi;
      const rateLimited = yield* Effect.flip(
        api.request({ host: "cnb.cool", operation: "testRate", path: "/rate-limited" }),
      );
      assert.strictEqual(rateLimited.reason, "rate-limited");
      assert.strictEqual(rateLimited.detail, "Too many requests");
      assert.strictEqual(rateLimited.retryAt, 30_000);

      const unauth = yield* Effect.flip(
        api.request({ host: "cnb.cool", operation: "testAuth", path: "/user" }),
      );
      assert.strictEqual(unauth.reason, "unauthenticated");
      assert.strictEqual(unauth.detail, "The task will not run because the user is not logged in.");
      assert.strictEqual(calls, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("follows same-origin redirects and blocks cross-origin redirects", () => {
    const layer = makeLayer((request) => {
      if (request.url === "https://api.cnb.cool/first") {
        return {
          status: 302,
          body: "",
          headers: { location: "https://api.cnb.cool/second" },
        };
      }
      if (request.url === "https://api.cnb.cool/second") {
        return { status: 200, body: "ok" };
      }
      if (request.url === "https://api.cnb.cool/leak") {
        return {
          status: 302,
          body: "",
          headers: { location: "https://evil.example/steal" },
        };
      }
      return { status: 404, body: '{"errmsg":"not found"}' };
    });
    return Effect.gen(function* () {
      const api = yield* CnbApi.CnbApi;
      const ok = yield* api.request({ host: "cnb.cool", operation: "redirect", path: "/first" });
      assert.strictEqual(ok, "ok");
      const blocked = yield* Effect.flip(
        api.request({ host: "cnb.cool", operation: "leak", path: "/leak" }),
      );
      assert.strictEqual(blocked.status, 302);
    }).pipe(Effect.provide(layer));
  });
});
