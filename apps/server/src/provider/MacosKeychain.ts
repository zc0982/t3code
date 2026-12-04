import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const K_CF_STRING_ENCODING_UTF8 = 0x08000100;
const ERR_SEC_DUPLICATE_ITEM = -25299;
const ERR_SEC_ITEM_NOT_FOUND = -25300;
const RTLD_DEFAULT = -2n;

const CF_LIBRARY = "t3-macos-keychain-cf";
const SEC_LIBRARY = "t3-macos-keychain-sec";
const SYS_LIBRARY = "t3-macos-keychain-sys";

export class MacosKeychainError extends Schema.TaggedError<MacosKeychainError>()(
  "MacosKeychainError",
  {
    operation: Schema.Literals(["load", "write", "delete"]),
    status: Schema.optional(Schema.Number),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.status === undefined
      ? this.detail
      : `${this.detail} (OSStatus ${String(this.status)}).`;
  }
}

const isMacosKeychainError = Schema.is(MacosKeychainError);

export interface MacosKeychainStoreService {
  readonly writeGenericPassword: (input: {
    readonly service: string;
    readonly account: string;
    readonly bytes: Uint8Array;
  }) => Effect.Effect<void, MacosKeychainError>;
  readonly deleteGenericPassword: (input: {
    readonly service: string;
    readonly account: string;
  }) => Effect.Effect<void, MacosKeychainError>;
}

export const MacosKeychainStore = Context.Reference<MacosKeychainStoreService | undefined>(
  "t3/provider/MacosKeychainStore",
  { defaultValue: () => undefined },
);

export type FfiBinding = Pick<typeof import("ffi-rs"), "DataType" | "load" | "open">;

const requireForFfi = NodeModule.createRequire(import.meta.url);

function asPointer(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  return BigInt(String(value));
}

interface SecurityFrameworkSymbols {
  readonly kSecClass: bigint;
  readonly kSecClassGenericPassword: bigint;
  readonly kSecAttrService: bigint;
  readonly kSecAttrAccount: bigint;
  readonly kSecAttrLabel: bigint;
  readonly kSecValueData: bigint;
  readonly kSecAttrAccess: bigint;
  readonly kCFTypeArrayCallBacks: bigint;
  readonly kCFTypeDictionaryKeyCallBacks: bigint;
  readonly kCFTypeDictionaryValueCallBacks: bigint;
}

export function createMacosKeychainStoreFromFfi(ffi: FfiBinding): MacosKeychainStoreService {
  const { DataType, load, open } = ffi;
  let initialized: SecurityFrameworkSymbols | undefined;

  const ensureInitialized = (): SecurityFrameworkSymbols => {
    if (initialized) return initialized;
    open({
      library: CF_LIBRARY,
      path: "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
    });
    open({
      library: SEC_LIBRARY,
      path: "/System/Library/Frameworks/Security.framework/Security",
    });
    open({
      library: SYS_LIBRARY,
      path: "/usr/lib/libSystem.B.dylib",
    });

    const dlsymPtr = (name: string): bigint => {
      const addr = asPointer(
        load({
          library: SYS_LIBRARY,
          funcName: "dlsym",
          retType: DataType.BigInt,
          paramsType: [DataType.BigInt, DataType.String],
          paramsValue: [RTLD_DEFAULT, name],
        }),
      );
      if (addr === 0n) {
        throw new MacosKeychainError({
          operation: "load",
          detail: `Could not resolve Security framework symbol '${name}'.`,
        });
      }
      return addr;
    };

    const readPtrAt = (name: string): bigint => {
      const symAddr = dlsymPtr(name);
      const buf = Buffer.alloc(8);
      load({
        library: SYS_LIBRARY,
        funcName: "memcpy",
        retType: DataType.BigInt,
        paramsType: [DataType.U8Array, DataType.BigInt, DataType.U64],
        paramsValue: [buf, symAddr, 8],
      });
      const ptr = buf.readBigUInt64LE(0);
      if (ptr === 0n) {
        throw new MacosKeychainError({
          operation: "load",
          detail: `Security framework symbol '${name}' resolved to a null pointer.`,
        });
      }
      return ptr;
    };

    initialized = {
      kSecClass: readPtrAt("kSecClass"),
      kSecClassGenericPassword: readPtrAt("kSecClassGenericPassword"),
      kSecAttrService: readPtrAt("kSecAttrService"),
      kSecAttrAccount: readPtrAt("kSecAttrAccount"),
      kSecAttrLabel: readPtrAt("kSecAttrLabel"),
      kSecValueData: readPtrAt("kSecValueData"),
      kSecAttrAccess: readPtrAt("kSecAttrAccess"),
      kCFTypeArrayCallBacks: dlsymPtr("kCFTypeArrayCallBacks"),
      kCFTypeDictionaryKeyCallBacks: dlsymPtr("kCFTypeDictionaryKeyCallBacks"),
      kCFTypeDictionaryValueCallBacks: dlsymPtr("kCFTypeDictionaryValueCallBacks"),
    };
    return initialized;
  };

  const cfRelease = (ref: bigint) => {
    if (ref !== 0n) {
      load({
        library: CF_LIBRARY,
        funcName: "CFRelease",
        retType: DataType.Void,
        paramsType: [DataType.BigInt],
        paramsValue: [ref],
      });
    }
  };

  const createCfString = (value: string): bigint => {
    const buf = Buffer.from(value, "utf8");
    const ref = asPointer(
      load({
        library: CF_LIBRARY,
        funcName: "CFStringCreateWithBytes",
        retType: DataType.BigInt,
        paramsType: [DataType.BigInt, DataType.U8Array, DataType.I64, DataType.U32, DataType.U8],
        paramsValue: [
          0n,
          buf.length > 0 ? buf : Buffer.alloc(1),
          buf.length,
          K_CF_STRING_ENCODING_UTF8,
          0,
        ],
      }),
    );
    if (ref === 0n) {
      throw new MacosKeychainError({
        operation: "write",
        detail: "Could not allocate CFString for macOS Keychain operation.",
      });
    }
    return ref;
  };

  const createCfData = (bytes: Uint8Array): bigint => {
    const buf = Buffer.from(bytes);
    const ref = asPointer(
      load({
        library: CF_LIBRARY,
        funcName: "CFDataCreate",
        retType: DataType.BigInt,
        paramsType: [DataType.BigInt, DataType.U8Array, DataType.I64],
        paramsValue: [0n, buf.length > 0 ? buf : Buffer.alloc(1), buf.length],
      }),
    );
    if (ref === 0n) {
      throw new MacosKeychainError({
        operation: "write",
        detail: "Could not allocate CFData for macOS Keychain operation.",
      });
    }
    return ref;
  };

  const createCfDictionary = (
    symbols: SecurityFrameworkSymbols,
    entries: ReadonlyArray<readonly [bigint, bigint]>,
  ): bigint => {
    const count = entries.length;
    const keysBuf = Buffer.alloc(count * 8);
    const valsBuf = Buffer.alloc(count * 8);
    for (const [index, [key, value]] of entries.entries()) {
      keysBuf.writeBigUInt64LE(key, index * 8);
      valsBuf.writeBigUInt64LE(value, index * 8);
    }
    const ref = asPointer(
      load({
        library: CF_LIBRARY,
        funcName: "CFDictionaryCreate",
        retType: DataType.BigInt,
        paramsType: [
          DataType.BigInt,
          DataType.U8Array,
          DataType.U8Array,
          DataType.I64,
          DataType.BigInt,
          DataType.BigInt,
        ],
        paramsValue: [
          0n,
          keysBuf,
          valsBuf,
          count,
          symbols.kCFTypeDictionaryKeyCallBacks,
          symbols.kCFTypeDictionaryValueCallBacks,
        ],
      }),
    );
    if (ref === 0n) {
      throw new MacosKeychainError({
        operation: "write",
        detail: "Could not allocate CFDictionary for macOS Keychain operation.",
      });
    }
    return ref;
  };

  const secTrustedAppFromPath = (appPath: string | null, refs: Array<bigint>): bigint => {
    const outRef = Buffer.alloc(8);
    const status = load({
      library: SEC_LIBRARY,
      funcName: "SecTrustedApplicationCreateFromPath",
      retType: DataType.I32,
      paramsType: [appPath === null ? DataType.BigInt : DataType.String, DataType.U8Array],
      paramsValue: [appPath === null ? 0n : appPath, outRef],
    });
    const ref = outRef.readBigUInt64LE(0);
    if (ref !== 0n) refs.push(ref);
    if (status !== 0 || ref === 0n) {
      throw new MacosKeychainError({
        operation: "write",
        status,
        detail: "Could not build trusted application entry for macOS Keychain access.",
      });
    }
    return ref;
  };

  const createKeychainAccess = (
    symbols: SecurityFrameworkSymbols,
    descriptor: bigint,
    refs: Array<bigint>,
  ): bigint => {
    // Trust both `/usr/bin/security` (used by Claude Code CLI) and this running binary.
    const securityApp = secTrustedAppFromPath("/usr/bin/security", refs);
    const selfApp = secTrustedAppFromPath(null, refs);
    const ptrsBuf = Buffer.alloc(16);
    ptrsBuf.writeBigUInt64LE(securityApp, 0);
    ptrsBuf.writeBigUInt64LE(selfApp, 8);
    const appList = asPointer(
      load({
        library: CF_LIBRARY,
        funcName: "CFArrayCreate",
        retType: DataType.BigInt,
        paramsType: [DataType.BigInt, DataType.U8Array, DataType.I64, DataType.BigInt],
        paramsValue: [0n, ptrsBuf, 2, symbols.kCFTypeArrayCallBacks],
      }),
    );
    if (appList !== 0n) refs.push(appList);
    if (appList === 0n) {
      throw new MacosKeychainError({
        operation: "write",
        detail: "Could not allocate trusted applications array for macOS Keychain access.",
      });
    }
    const outAccess = Buffer.alloc(8);
    const status = load({
      library: SEC_LIBRARY,
      funcName: "SecAccessCreate",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.BigInt, DataType.U8Array],
      paramsValue: [descriptor, appList, outAccess],
    });
    const accessRef = outAccess.readBigUInt64LE(0);
    if (accessRef !== 0n) refs.push(accessRef);
    if (status !== 0 || accessRef === 0n) {
      throw new MacosKeychainError({
        operation: "write",
        status,
        detail: "Could not create macOS Keychain ACL.",
      });
    }
    return accessRef;
  };

  const writeGenericPassword: MacosKeychainStoreService["writeGenericPassword"] = ({
    service,
    account,
    bytes,
  }) =>
    Effect.try({
      try: () => {
        const symbols = ensureInitialized();
        const refs: Array<bigint> = [];
        try {
          const cfService = createCfString(service);
          refs.push(cfService);
          const cfAccount = createCfString(account);
          refs.push(cfAccount);
          const cfData = createCfData(bytes);
          refs.push(cfData);
          const accessRef = createKeychainAccess(symbols, cfService, refs);

          const queryDict = createCfDictionary(symbols, [
            [symbols.kSecClass, symbols.kSecClassGenericPassword],
            [symbols.kSecAttrService, cfService],
            [symbols.kSecAttrAccount, cfAccount],
          ]);
          refs.push(queryDict);

          const addDict = createCfDictionary(symbols, [
            [symbols.kSecClass, symbols.kSecClassGenericPassword],
            [symbols.kSecAttrService, cfService],
            [symbols.kSecAttrAccount, cfAccount],
            [symbols.kSecAttrLabel, cfService],
            [symbols.kSecValueData, cfData],
            [symbols.kSecAttrAccess, accessRef],
          ]);
          refs.push(addDict);

          let status = load({
            library: SEC_LIBRARY,
            funcName: "SecItemAdd",
            retType: DataType.I32,
            paramsType: [DataType.BigInt, DataType.BigInt],
            paramsValue: [addDict, 0n],
          });

          if (status === ERR_SEC_DUPLICATE_ITEM) {
            const deleteStatus = load({
              library: SEC_LIBRARY,
              funcName: "SecItemDelete",
              retType: DataType.I32,
              paramsType: [DataType.BigInt],
              paramsValue: [queryDict],
            });
            if (deleteStatus !== 0 && deleteStatus !== ERR_SEC_ITEM_NOT_FOUND) {
              throw new MacosKeychainError({
                operation: "write",
                status: deleteStatus,
                detail: "Could not replace existing macOS Keychain item.",
              });
            }
            status = load({
              library: SEC_LIBRARY,
              funcName: "SecItemAdd",
              retType: DataType.I32,
              paramsType: [DataType.BigInt, DataType.BigInt],
              paramsValue: [addDict, 0n],
            });
          }

          if (status !== 0) {
            throw new MacosKeychainError({
              operation: "write",
              status,
              detail: "Could not write macOS Keychain item.",
            });
          }
        } finally {
          for (let index = refs.length - 1; index >= 0; index -= 1) {
            try {
              cfRelease(refs[index]!);
            } catch {}
          }
        }
      },
      catch: (cause) =>
        isMacosKeychainError(cause)
          ? cause
          : new MacosKeychainError({
              operation: "write",
              detail: "Could not write macOS Keychain item.",
              cause,
            }),
    });

  const deleteGenericPassword: MacosKeychainStoreService["deleteGenericPassword"] = ({
    service,
    account,
  }) =>
    Effect.try({
      try: () => {
        const symbols = ensureInitialized();
        const refs: Array<bigint> = [];
        try {
          const cfService = createCfString(service);
          refs.push(cfService);
          const cfAccount = createCfString(account);
          refs.push(cfAccount);
          const queryDict = createCfDictionary(symbols, [
            [symbols.kSecClass, symbols.kSecClassGenericPassword],
            [symbols.kSecAttrService, cfService],
            [symbols.kSecAttrAccount, cfAccount],
          ]);
          refs.push(queryDict);

          const status = load({
            library: SEC_LIBRARY,
            funcName: "SecItemDelete",
            retType: DataType.I32,
            paramsType: [DataType.BigInt],
            paramsValue: [queryDict],
          });
          if (status !== 0 && status !== ERR_SEC_ITEM_NOT_FOUND) {
            throw new MacosKeychainError({
              operation: "delete",
              status,
              detail: "Could not delete macOS Keychain item.",
            });
          }
        } finally {
          for (let index = refs.length - 1; index >= 0; index -= 1) {
            try {
              cfRelease(refs[index]!);
            } catch {}
          }
        }
      },
      catch: (cause) =>
        isMacosKeychainError(cause)
          ? cause
          : new MacosKeychainError({
              operation: "delete",
              detail: "Could not delete macOS Keychain item.",
              cause,
            }),
    });

  return {
    writeGenericPassword,
    deleteGenericPassword,
  };
}

export const makeLive = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return undefined;
  const loadStore = yield* Effect.cached(
    Effect.try({
      try: () =>
        createMacosKeychainStoreFromFfi(requireForFfi("ffi-rs") as typeof import("ffi-rs")),
      catch: (cause) =>
        new MacosKeychainError({
          operation: "load",
          detail: "Could not load macOS Security framework binding.",
          cause,
        }),
    }),
  );
  return {
    writeGenericPassword: (input) =>
      loadStore.pipe(Effect.flatMap((store) => store.writeGenericPassword(input))),
    deleteGenericPassword: (input) =>
      loadStore.pipe(Effect.flatMap((store) => store.deleteGenericPassword(input))),
  } satisfies MacosKeychainStoreService;
});
