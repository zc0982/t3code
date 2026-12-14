import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  createMacosKeychainStoreFromFfi,
  MacosKeychainError,
  makeLive,
  type FfiBinding,
} from "./MacosKeychain.ts";

function makeFakeFfi(options?: {
  readonly duplicateFirstAdd?: boolean;
  readonly failSecItemAddStatus?: number;
  readonly failSecAccessStatus?: number;
}) {
  let nextHandle = 1000n;
  const allocated = new Map<bigint, string>();
  const released: Array<bigint> = [];
  const symbols = new Map<string, bigint>();
  const symbolPointers = new Map<bigint, bigint>();
  const calls: Array<{ library: string; funcName: string; paramsValue: Array<unknown> }> = [];
  let addCount = 0;

  const ensureSymbol = (name: string) => {
    const existing = symbols.get(name);
    if (existing !== undefined) return existing;
    const symAddr = nextHandle;
    nextHandle += 16n;
    const ptr = nextHandle;
    nextHandle += 16n;
    symbols.set(name, symAddr);
    symbolPointers.set(symAddr, ptr);
    return symAddr;
  };

  const fakeDataType = {
    String: 0,
    I32: 1,
    Void: 7,
    I64: 8,
    U8: 9,
    U8Array: 10,
    U64: 12,
    BigInt: 16,
    U32: 20,
  };
  const ffi: FfiBinding = {
    DataType: fakeDataType as unknown as FfiBinding["DataType"],
    open: () => {},
    load: (({
      library,
      funcName,
      paramsValue,
    }: {
      library: string;
      funcName: string;
      paramsValue: Array<unknown>;
    }) => {
      calls.push({ library, funcName, paramsValue });
      switch (funcName) {
        case "dlsym":
          return ensureSymbol(String(paramsValue[1]));
        case "memcpy": {
          const buf = paramsValue[0] as Buffer;
          const symAddr = BigInt(paramsValue[1] as bigint | number | string);
          buf.writeBigUInt64LE(symbolPointers.get(symAddr) ?? 0n, 0);
          return 0n;
        }
        case "CFStringCreateWithBytes":
        case "CFDataCreate":
        case "CFArrayCreate":
        case "CFDictionaryCreate": {
          const handle = nextHandle;
          nextHandle += 16n;
          allocated.set(handle, funcName);
          return handle;
        }
        case "SecTrustedApplicationCreateFromPath": {
          const out = paramsValue[1] as Buffer;
          const handle = nextHandle;
          nextHandle += 16n;
          allocated.set(handle, funcName);
          out.writeBigUInt64LE(handle, 0);
          return 0;
        }
        case "SecAccessCreate": {
          if (options?.failSecAccessStatus !== undefined) {
            return options.failSecAccessStatus;
          }
          const out = paramsValue[2] as Buffer;
          const handle = nextHandle;
          nextHandle += 16n;
          allocated.set(handle, funcName);
          out.writeBigUInt64LE(handle, 0);
          return 0;
        }
        case "SecItemAdd": {
          addCount += 1;
          if (options?.duplicateFirstAdd && addCount === 1) return -25299;
          if (options?.failSecItemAddStatus !== undefined) return options.failSecItemAddStatus;
          return 0;
        }
        case "SecItemDelete":
          return 0;
        case "CFRelease":
          released.push(BigInt(paramsValue[0] as bigint | number | string));
          return undefined;
        default:
          throw new Error(`Unexpected FFI call: ${library}.${funcName}`);
      }
    }) as FfiBinding["load"],
  };

  return { ffi, allocated, released, calls };
}

it.effect("returns undefined from makeLive on non-darwin platforms", () =>
  Effect.gen(function* () {
    const linuxStore = yield* makeLive.pipe(Effect.provideService(HostProcess.Platform, "linux"));
    const winStore = yield* makeLive.pipe(Effect.provideService(HostProcess.Platform, "win32"));
    assert.isUndefined(linuxStore);
    assert.isUndefined(winStore);
  }),
);

it.effect(
  "writes and replaces Keychain items via SecItemAdd/SecItemDelete and releases every CFRef",
  () =>
    Effect.gen(function* () {
      const fake = makeFakeFfi({ duplicateFirstAdd: true });
      const store = createMacosKeychainStoreFromFfi(fake.ffi);

      yield* store.writeGenericPassword({
        service: "Claude Code-credentials-test",
        account: "tester",
        bytes: new TextEncoder().encode('{"claudeAiOauth":{"accessToken":"tok"}}'),
      });

      const secCalls = fake.calls.filter((call) => call.funcName.startsWith("Sec"));
      assert.deepStrictEqual(
        secCalls.map((call) => call.funcName),
        [
          "SecTrustedApplicationCreateFromPath",
          "SecTrustedApplicationCreateFromPath",
          "SecAccessCreate",
          "SecItemAdd",
          "SecItemDelete",
          "SecItemAdd",
        ],
      );
      assert.strictEqual(fake.released.length, fake.allocated.size);
      for (const ref of fake.allocated.keys()) {
        assert.include(fake.released, ref);
      }

      yield* store.deleteGenericPassword({
        service: "Claude Code-credentials-test",
        account: "tester",
      });
      assert.strictEqual(fake.released.length, fake.allocated.size);
    }),
);

it.effect(
  "releases allocated CFRefs and omits secret bytes from errors when Security framework fails",
  () =>
    Effect.gen(function* () {
      const fake = makeFakeFfi({ failSecItemAddStatus: -25293 });
      const store = createMacosKeychainStoreFromFfi(fake.ffi);
      const sentinel = "super-secret-oauth-token-must-not-leak";

      const exit = yield* store
        .writeGenericPassword({
          service: "Claude Code-credentials-fail",
          account: "tester",
          bytes: new TextEncoder().encode(sentinel),
        })
        .pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.notInclude(String(exit.cause), sentinel);
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
        assert.instanceOf(failure, MacosKeychainError);
      }
      assert.strictEqual(fake.released.length, fake.allocated.size);
    }),
);
