// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native state.vscdb database.
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  createWindowsCredentialReaderFromFfi,
  decodeAntigravityIdeState,
  decodeAntigravityLocalSignIn,
  openWindowsCredentialReader,
  scanAntigravityLocalSignIns,
  type WindowsCredentialFfi,
} from "./antigravityLocalSignIns.ts";

// Shaped like agy 1.5's keychain entry, which the Antigravity app shares.
const appSignIn = JSON.stringify({
  token: { access_token: "access", refresh_token: "app-refresh-token", expires_in: 3599 },
  auth_method: "consumer",
  id_token_email: "person@example.com",
  writer_id: "writer",
});
const appSignInWithoutEmail = JSON.stringify({
  token: { access_token: "access", refresh_token: "app-refresh-token", expires_in: 3599 },
  auth_method: "consumer",
});
// The ACP entry is Google's authorized-user credential, which names no account.
const acpSignIn = JSON.stringify({
  client_id: "client.apps.googleusercontent.com",
  client_secret: "secret",
  refresh_token: "acp-refresh-token",
  token_uri: "https://oauth2.googleapis.com/token",
});

function encodeVarint(value: number): Uint8Array {
  const bytes: Array<number> = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
  return Uint8Array.from(bytes);
}

function encodeProtoField(field: number, bytes: Uint8Array): Uint8Array {
  const tag = encodeVarint(field * 8 + 2);
  const len = encodeVarint(bytes.byteLength);
  return Buffer.concat([tag, len, bytes]);
}

function encodeProtoString(field: number, value: string): Uint8Array {
  return encodeProtoField(field, Buffer.from(value, "utf8"));
}

function encodeUnifiedTopic(
  entries: ReadonlyArray<{
    readonly key: string;
    readonly payload: Uint8Array;
    readonly raw?: boolean;
  }>,
): string {
  const encodedEntries = entries.map(({ key, payload, raw }) => {
    const rowPayload = raw ? payload : Buffer.from(Base64.encode(payload), "utf8");
    const row = encodeProtoField(1, rowPayload);
    const dataEntry = Buffer.concat([encodeProtoString(1, key), encodeProtoField(2, row)]);
    return encodeProtoField(1, dataEntry);
  });
  return Base64.encode(Buffer.concat(encodedEntries));
}

function makeJwt(email: string): string {
  const header = Base64Url.encode(JSON.stringify({ alg: "RS256" }));
  const payload = Base64Url.encode(JSON.stringify({ email }));
  return `${header}.${payload}.sig`;
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("antigravityLocalSignIns", (it) => {
  it("decodes keychain, file, and authorized-user sign-ins", () => {
    const app = { email: "person@example.com", refreshToken: "app-refresh-token" };
    assert.deepEqual(decodeAntigravityLocalSignIn(appSignIn), app);
    assert.deepEqual(
      decodeAntigravityLocalSignIn(`go-keyring-base64:${Base64.encode(appSignIn)}\n`),
      app,
    );
    assert.deepEqual(decodeAntigravityLocalSignIn(acpSignIn), {
      email: "",
      refreshToken: "acp-refresh-token",
    });
    for (const badEmail of [
      "app-refresh-token",
      "not-an-email",
      "@example.com",
      "user@",
      `${"a".repeat(315)}@example.com`,
    ]) {
      assert.deepEqual(
        decodeAntigravityLocalSignIn(
          JSON.stringify({
            token: { refresh_token: "app-refresh-token" },
            auth_method: "consumer",
            id_token_email: badEmail,
          }),
        ),
        { email: "", refreshToken: "app-refresh-token" },
      );
    }
    for (const unusable of [
      "",
      "go-keyring-base64:!!",
      JSON.stringify({ token: { refresh_token: "t" }, auth_method: "enterprise" }),
    ]) {
      assert.isUndefined(decodeAntigravityLocalSignIn(unusable));
    }
  });

  it("reads Windows Credential Manager generic entries via ffi-rs and always frees pointers", () => {
    const headerPtr = 0x1000_0000n;
    const blobPtr = 0x2000_0000n;
    const freed: Array<bigint> = [];
    const reads: Array<{ readonly target: unknown; readonly type: unknown }> = [];
    let currentHeader = Buffer.alloc(48);
    let currentBlob = Buffer.alloc(0);

    let throwOnBlobRead = false;
    const mockFfi: WindowsCredentialFfi = {
      DataType: {
        I32: 1,
        U32: 20,
        U64: 12,
        U8Array: 10,
        WString: 15,
        BigInt: 16,
        Void: 7,
      } as WindowsCredentialFfi["DataType"],
      open: () => {},
      load: ((params: {
        library: string;
        funcName: string;
        paramsValue: ReadonlyArray<unknown>;
      }) => {
        if (params.funcName === "CredReadW") {
          const [target, type, , credPtrOut] = params.paramsValue;
          reads.push({ target, type });
          const out = credPtrOut as Buffer;
          if (target === "gemini:antigravity" || target === "gemini:oversized") {
            out.writeBigInt64LE(headerPtr, 0);
            return 1;
          }
          out.writeBigInt64LE(0n, 0);
          return 0;
        }
        if (params.funcName === "RtlMoveMemory") {
          const [dest, srcPtr, size] = params.paramsValue as [Buffer, bigint, number];
          if (srcPtr === headerPtr) {
            currentHeader.copy(dest, 0, 0, Number(size));
          } else if (srcPtr === blobPtr) {
            if (throwOnBlobRead) {
              throw new Error("Simulated Win32 memory copy failure.");
            }
            currentBlob.copy(dest, 0, 0, Number(size));
          }
          return undefined;
        }
        if (params.funcName === "CredFree") {
          freed.push(params.paramsValue[0] as bigint);
          return undefined;
        }
        return undefined;
      }) as WindowsCredentialFfi["load"],
    };

    const read = createWindowsCredentialReaderFromFfi(mockFfi);

    currentBlob = Buffer.from(appSignIn, "utf8");
    currentHeader = Buffer.alloc(48);
    currentHeader.writeUInt32LE(currentBlob.byteLength, 32);
    currentHeader.writeBigInt64LE(blobPtr, 40);
    assert.equal(read("gemini:antigravity"), appSignIn);
    assert.deepEqual(reads[0], { target: "gemini:antigravity", type: 1 });
    assert.deepEqual(freed, [headerPtr]);

    assert.isUndefined(read("gemini:missing"));
    assert.deepEqual(freed, [headerPtr]);

    currentHeader = Buffer.alloc(48);
    currentHeader.writeUInt32LE(64 * 1024 + 1, 32);
    currentHeader.writeBigInt64LE(blobPtr, 40);
    assert.isUndefined(read("gemini:oversized"));
    assert.deepEqual(freed, [headerPtr, headerPtr]);

    currentBlob = Buffer.from([0xff, 0xfe]);
    currentHeader = Buffer.alloc(48);
    currentHeader.writeUInt32LE(currentBlob.byteLength, 32);
    currentHeader.writeBigInt64LE(blobPtr, 40);
    assert.isUndefined(read("gemini:antigravity"));
    assert.deepEqual(freed, [headerPtr, headerPtr, headerPtr]);

    throwOnBlobRead = true;
    assert.throws(() => read("gemini:antigravity"), "Simulated Win32 memory copy failure.");
    assert.deepEqual(freed, [headerPtr, headerPtr, headerPtr, headerPtr]);
  });

  it.effect.runIf(
    HostProcess.Platform.defaultValue() === "win32" &&
      (HostProcess.Architecture.defaultValue() === "x64" ||
        HostProcess.Architecture.defaultValue() === "arm64"),
  )("binds Windows Credential Manager DLLs via ffi-rs without reading stored credentials", () =>
    Effect.sync(() => {
      assert.isUndefined(openWindowsCredentialReader()("t3-code-nonexistent-credential-probe"));
    }),
  );

  it("decodes VS Code-based Antigravity IDE state in unified and legacy formats", () => {
    const unifiedOauthInfo = Buffer.concat([
      encodeProtoString(1, "ya29.access"),
      encodeProtoString(3, "ide-unified-refresh"),
      encodeProtoString(5, makeJwt("jwt@example.com")),
    ]);
    const userStatus = encodeProtoString(7, "status@example.com");
    assert.deepEqual(
      decodeAntigravityIdeState(
        new Map([
          [
            "antigravityUnifiedStateSync.oauthToken",
            encodeUnifiedTopic([{ key: "oauthTokenInfoSentinelKey", payload: unifiedOauthInfo }]),
          ],
          [
            "antigravityUnifiedStateSync.userStatus",
            encodeUnifiedTopic([{ key: "userStatusSentinelKey", payload: userStatus }]),
          ],
        ]),
      ),
      { email: "jwt@example.com", refreshToken: "ide-unified-refresh" },
    );

    const noJwtOauthInfo = encodeProtoString(3, "ide-status-refresh");
    assert.deepEqual(
      decodeAntigravityIdeState(
        new Map([
          [
            "antigravityUnifiedStateSync.oauthToken",
            encodeUnifiedTopic([{ key: "oauthTokenInfoSentinelKey", payload: noJwtOauthInfo }]),
          ],
          [
            "antigravityUnifiedStateSync.userStatus",
            encodeUnifiedTopic([{ key: "userStatusSentinelKey", payload: userStatus }]),
          ],
        ]),
      ),
      { email: "status@example.com", refreshToken: "ide-status-refresh" },
    );

    const signedInContext = Buffer.from(
      JSON.stringify({ state: "signedIn", token: { refreshToken: "ide-context-refresh" } }),
      "utf8",
    );
    assert.deepEqual(
      decodeAntigravityIdeState(
        new Map([
          [
            "antigravityUnifiedStateSync.oauthToken",
            encodeUnifiedTopic([
              { key: "authStateWithContextSentinelKey", payload: signedInContext, raw: true },
            ]),
          ],
          [
            "cloudcode.userState",
            JSON.stringify({ state: "signedIn", user: { email: "cloudcode@example.com" } }),
          ],
        ]),
      ),
      { email: "cloudcode@example.com", refreshToken: "ide-context-refresh" },
    );

    const legacyOauth = encodeProtoString(3, "ide-legacy-refresh");
    const legacyState = Buffer.concat([
      encodeProtoField(6, legacyOauth),
      encodeProtoField(19, encodeProtoString(7, "legacy@example.com")),
    ]);
    assert.deepEqual(
      decodeAntigravityIdeState(
        new Map([["jetskiStateSync.agentManagerInitState", Base64.encode(legacyState)]]),
      ),
      { email: "legacy@example.com", refreshToken: "ide-legacy-refresh" },
    );

    assert.deepEqual(
      decodeAntigravityIdeState(
        new Map([
          [
            "jetskiStateSync.agentManagerInitState",
            Base64.encode(encodeProtoField(6, legacyOauth)),
          ],
          ["agy.onboarding.lastLoginUsername", "other-account@example.com"],
          ["jetski.onboarding.lastLoginUsername", "other-account@example.com"],
          ["antigravityAuthStatus", JSON.stringify({ email: "other-account@example.com" })],
        ]),
      ),
      { email: "", refreshToken: "ide-legacy-refresh" },
    );

    assert.deepEqual(
      decodeAntigravityIdeState(
        new Map([
          [
            "antigravityUnifiedStateSync.oauthToken",
            encodeUnifiedTopic([
              {
                key: "oauthTokenInfoSentinelKey",
                payload: encodeProtoString(5, makeJwt("wrong-account@example.com")),
              },
              { key: "authStateWithContextSentinelKey", payload: signedInContext, raw: true },
            ]),
          ],
        ]),
      ),
      { email: "", refreshToken: "ide-context-refresh" },
    );

    const signedOutContext = Buffer.from(
      JSON.stringify({ state: "signedOut", token: { refreshToken: "stale-token" } }),
      "utf8",
    );
    for (const unusable of [
      new Map<string, string>(),
      new Map([
        [
          "antigravityUnifiedStateSync.oauthToken",
          encodeUnifiedTopic([
            { key: "authStateWithContextSentinelKey", payload: signedOutContext, raw: true },
          ]),
        ],
      ]),
      new Map([
        [
          "antigravityUnifiedStateSync.oauthToken",
          encodeUnifiedTopic([
            { key: "oauthTokenInfoSentinelKey", payload: encodeProtoString(3, "stale-oauth") },
            { key: "authStateWithContextSentinelKey", payload: signedOutContext, raw: true },
          ]),
        ],
        ["jetskiStateSync.agentManagerInitState", Base64.encode(legacyState)],
      ]),
      new Map([
        [
          "antigravityUnifiedStateSync.oauthToken",
          encodeUnifiedTopic([
            { key: "oauthTokenInfoSentinelKey", payload: encodeProtoString(3, "stale-oauth") },
          ]),
        ],
        [
          "cloudcode.userState",
          JSON.stringify({ state: "signedOut", user: { email: "stale@example.com" } }),
        ],
      ]),
      new Map([
        ["antigravityUnifiedStateSync.oauthToken", "not-valid-base64!"],
        ["jetskiStateSync.agentManagerInitState", Base64.encode(legacyState)],
      ]),
    ]) {
      assert.isUndefined(decodeAntigravityIdeState(unusable));
    }
  });

  it.effect(
    "finds app, IDE state.vscdb, and ACP sign-ins once each and enriches missing emails",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-scan-" });
        const writeGemini = (segments: ReadonlyArray<string>, contents: string) => {
          const target = path.join(userHome, ".gemini", ...segments);
          return fileSystem
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(target, contents)));
        };

        yield* writeGemini(["antigravity", "antigravity-oauth-token"], appSignIn);
        yield* writeGemini(["antigravity-acp", "acp_token.json"], acpSignIn);
        yield* writeGemini(["jetski-standalone-oauth-token"], "x".repeat(70 * 1024));

        const ideDbPath = path.join(
          userHome,
          "AppData",
          "Roaming",
          "Antigravity IDE",
          "User",
          "globalStorage",
          "state.vscdb",
        );
        yield* fileSystem.makeDirectory(path.dirname(ideDbPath), { recursive: true });
        const oauthTopic = encodeUnifiedTopic([
          { key: "oauthTokenInfoSentinelKey", payload: encodeProtoString(3, "ide-refresh-token") },
        ]);
        const userStatusTopic = encodeUnifiedTopic([
          { key: "userStatusSentinelKey", payload: encodeProtoString(7, "ide@example.com") },
        ]);
        const db = new NodeSqlite.DatabaseSync(ideDbPath);
        try {
          db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
          const insert = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
          insert.run("antigravityUnifiedStateSync.oauthToken", oauthTopic);
          insert.run("antigravityUnifiedStateSync.userStatus", userStatusTopic);
        } finally {
          db.close();
        }

        const legacyDbPath = path.join(
          userHome,
          "AppData",
          "Roaming",
          "antigravity-ide",
          "User",
          "globalStorage",
          "state.vscdb",
        );
        yield* fileSystem.makeDirectory(path.dirname(legacyDbPath), { recursive: true });
        const largeLegacyParts: Array<Uint8Array> = [
          encodeProtoField(6, encodeProtoString(3, "large-legacy-refresh")),
          encodeProtoField(19, encodeProtoString(7, "legacy-large@example.com")),
        ];
        for (let index = 0; index < 32; index += 1) {
          largeLegacyParts.push(
            encodeProtoString(13, `file:///workspace/${index}/${"a".repeat(2_000)}`),
          );
        }
        const largeLegacyState = Base64.encode(Buffer.concat(largeLegacyParts));
        assert.isAbove(Buffer.byteLength(largeLegacyState, "utf8"), 80 * 1024);
        const legacyDb = new NodeSqlite.DatabaseSync(legacyDbPath);
        try {
          legacyDb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
          const insert = legacyDb.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
          insert.run("jetskiStateSync.agentManagerInitState", largeLegacyState);
          insert.run("cloudcode.userState", Uint8Array.from([0xff, 0xfe]));
        } finally {
          legacyDb.close();
        }

        const found = yield* scanAntigravityLocalSignIns({
          platform: "win32",
          userHome,
          readKeyring: (account) =>
            account === "antigravity" ? Effect.succeed(appSignInWithoutEmail) : Effect.undefined,
        });

        assert.deepEqual(
          found.map(({ source, account }) => ({ source, account })),
          [
            {
              source: "app",
              account: { email: "person@example.com", refreshToken: "app-refresh-token" },
            },
            {
              source: "ide",
              account: { email: "ide@example.com", refreshToken: "ide-refresh-token" },
            },
            {
              source: "ide",
              account: { email: "legacy-large@example.com", refreshToken: "large-legacy-refresh" },
            },
            { source: "acp", account: { email: "", refreshToken: "acp-refresh-token" } },
          ],
        );
        for (const signIn of found) {
          assert.match(signIn.id, /^[0-9a-f]{32}$/u);
          assert.notInclude(signIn.id, signIn.account.refreshToken);
        }

        yield* writeGemini(["antigravity-acp", "acp_token.json"], appSignIn);
        const deduplicated = yield* scanAntigravityLocalSignIns({
          platform: "win32",
          userHome,
          readKeyring: () => Effect.undefined,
        });
        assert.deepEqual(
          deduplicated.map((signIn) => signIn.source),
          ["app", "ide", "ide"],
        );
      }).pipe(Effect.scoped),
  );
});
