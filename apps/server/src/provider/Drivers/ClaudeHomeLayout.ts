// oxlint-disable-next-line effecttsgo/node-builtin-import -- Windows unprivileged directory junctions require node:fs symlink('junction').
import * as NodeFS from "node:fs";

import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface ClaudeHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
}

const KNOWN_SHARED_DIRECTORIES = [
  "projects",
  "transcripts",
  "file-history",
  "todos",
  "tasks",
  "plans",
  "session-env",
  "shell-snapshots",
  "paste-cache",
  "skills",
  "plugins",
  "agents",
  "commands",
  "rules",
  "output-styles",
  "workflows",
] as const;

const OPTIONAL_SHARED_ENTRIES = [
  "settings.json",
  "settings.local.json",
  "CLAUDE.md",
  "history.jsonl",
  "keybindings.json",
  "hooks",
] as const;

const ALLOWED_SHARED_ENTRY_NAMES = new Set<string>([
  ...KNOWN_SHARED_DIRECTORIES,
  ...OPTIONAL_SHARED_ENTRIES,
]);

const PROTECTED_PRIVATE_ENTRY_NAMES = new Set([".claude.json", ".credentials.json"]);

export const resolveClaudeSharedHomePath = Effect.fn("resolveClaudeSharedHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited = environment?.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(home, ".claude"));
});

export const resolveClaudeHomeLayout = Effect.fn("resolveClaudeHomeLayout")(function* (
  config: Pick<ClaudeSettings, "homePath" | "shadowHomePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ClaudeHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = yield* resolveClaudeSharedHomePath(config, environment);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    const hasCustomHome =
      config.homePath.trim().length > 0 || Boolean(environment?.CLAUDE_CONFIG_DIR?.trim());
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: hasCustomHome ? sharedHomePath : undefined,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
  };
});

export const resolveCanonicalPath = Effect.fn("ClaudeHomeLayout.resolveCanonicalPath")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
): Effect.fn.Return<string> {
  const resolved = path.resolve(targetPath);
  const trailing: Array<string> = [];
  let cursor = resolved;
  while (true) {
    const canonical = yield* fileSystem
      .realPath(cursor)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (canonical !== undefined) {
      return trailing.length === 0 ? canonical : path.join(canonical, ...trailing.toReversed());
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
});

function isPathWithinOrEqual(
  path: Path.Path,
  parent: string,
  child: string,
  platform: NodeJS.Platform,
): boolean {
  const normalizedParent = path.resolve(parent);
  const normalizedChild = path.resolve(child);
  const comparableParent = platform === "win32" ? normalizedParent.toLowerCase() : normalizedParent;
  const comparableChild = platform === "win32" ? normalizedChild.toLowerCase() : normalizedChild;
  const relative = path.relative(comparableParent, comparableChild);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isSameOrNestedClaudeHomePath(
  path: Path.Path,
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    isPathWithinOrEqual(path, left, right, platform) ||
    isPathWithinOrEqual(path, right, left, platform)
  );
}

export const writePrivateFileExclusive0600 = (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  data: string | Uint8Array,
) => {
  const writeEffect =
    typeof data === "string"
      ? fileSystem.writeFileString(filePath, data, { flag: "wx", mode: 0o600 })
      : fileSystem.writeFile(filePath, data, { flag: "wx", mode: 0o600 });
  return writeEffect.pipe(
    Effect.tapError((error) =>
      error.reason._tag === "AlreadyExists"
        ? Effect.void
        : fileSystem.remove(filePath).pipe(Effect.ignore),
    ),
  );
};

let atomicTempSequence = 0;

export const atomicWritePrivateFile0600 = Effect.fn("ClaudeHomeLayout.atomicWritePrivateFile0600")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    filePath: string,
    data: string | Uint8Array,
  ) {
    const nowMillis = yield* Clock.currentTimeMillis;
    const sequence = yield* Effect.sync(() => {
      atomicTempSequence += 1;
      return atomicTempSequence.toString(36);
    });
    const tempPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.tmp.${process.pid}.${nowMillis.toString(36)}.${sequence}`,
    );
    yield* writePrivateFileExclusive0600(fileSystem, tempPath, data);
    yield* fileSystem
      .rename(tempPath, filePath)
      .pipe(Effect.onError(() => fileSystem.remove(tempPath).pipe(Effect.ignore)));
  },
);

export const resolveClaudeContinuationKey = Effect.fn("resolveClaudeContinuationKey")(function* (
  candidateHomePath: string,
): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectsPath = path.join(candidateHomePath, "projects");
  const hasProjects = yield* fileSystem
    .exists(projectsPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (hasProjects) {
    const canonicalProjects = yield* fileSystem
      .realPath(projectsPath)
      .pipe(Effect.orElseSucceed(() => projectsPath));
    return path.basename(canonicalProjects) === "projects"
      ? `claude:home:${path.dirname(canonicalProjects)}`
      : `claude:projects:${canonicalProjects}`;
  }
  // Two instances that reach one Claude home through a symlink share sessions, so they can resume.
  // Only the key uses the real path: the spawn keeps the literal path, which names the Keychain login.
  const canonicalHomePath = yield* fileSystem
    .realPath(candidateHomePath)
    .pipe(Effect.orElseSucceed(() => candidateHomePath));
  return `claude:home:${canonicalHomePath}`;
});

const ClaudeShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class ClaudeShadowHomeFileSystemError extends Schema.TaggedError<ClaudeShadowHomeFileSystemError>()(
  "ClaudeShadowHomeFileSystemError",
  {
    ...ClaudeShadowHomeContext,
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "symlink",
      "link",
      "writeFile",
      "chmod",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Claude shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class ClaudeShadowHomePathConflictError extends Schema.TaggedError<ClaudeShadowHomePathConflictError>()(
  "ClaudeShadowHomePathConflictError",
  ClaudeShadowHomeContext,
) {
  override get message(): string {
    return `Claude shadow home path '${this.effectiveHomePath}' must not match or nest inside the shared home path '${this.sharedHomePath}'.`;
  }
}

export class ClaudeShadowHomeEntryConflictError extends Schema.TaggedError<ClaudeShadowHomeEntryConflictError>()(
  "ClaudeShadowHomeEntryConflictError",
  {
    ...ClaudeShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Claude shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class ClaudeShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<ClaudeShadowHomePrivateEntrySymlinkError>()(
  "ClaudeShadowHomePrivateEntrySymlinkError",
  {
    ...ClaudeShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Claude shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const ClaudeShadowHomeError = Schema.Union([
  ClaudeShadowHomeFileSystemError,
  ClaudeShadowHomePathConflictError,
  ClaudeShadowHomeEntryConflictError,
  ClaudeShadowHomePrivateEntrySymlinkError,
]);
export type ClaudeShadowHomeError = typeof ClaudeShadowHomeError.Type;

type LinkState =
  | { readonly _tag: "Missing" }
  | { readonly _tag: "NotSymlink" }
  | { readonly _tag: "Symlink"; readonly target: string };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("ClaudeHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, ClaudeShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new ClaudeShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

function isWindowsSymlinkPrivilegeError(error: PlatformError.PlatformError): boolean {
  if (error.reason._tag === "PermissionDenied") return true;
  const cause = error.reason.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause.code === "EPERM" || cause.code === "EACCES")
  );
}

const removeDisallowedSharedSymlink = Effect.fn("ClaudeHomeLayout.removeDisallowedSharedSymlink")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly canonicalSharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly entryName: string;
  }): Effect.fn.Return<void, ClaudeShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryPath = path.join(input.effectiveHomePath, input.entryName);
    const state = yield* readLinkState({ ...input, linkPath: entryPath });
    if (state._tag !== "Symlink") return;
    const resolvedExisting = path.resolve(path.dirname(entryPath), state.target);
    const sharedTarget = path.join(input.sharedHomePath, input.entryName);
    const canonicalTarget = path.join(input.canonicalSharedHomePath, input.entryName);
    if (resolvedExisting === sharedTarget || resolvedExisting === canonicalTarget) {
      yield* input.fileSystem.remove(entryPath).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new ClaudeShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "remove",
              path: entryPath,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
    }
  },
);

const ensureSymlink = Effect.fn("ClaudeHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, ClaudeShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const [state, targetStat] = yield* Effect.all([
    readLinkState({ ...input, linkPath: link }),
    input.fileSystem.stat(target).pipe(Effect.orElseSucceed(() => undefined)),
  ]);
  const targetIsDirectory = targetStat?.type === "Directory";

  const symlinkError = (operation: "symlink" | "link", cause: unknown) =>
    new ClaudeShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: link,
      targetPath: target,
      entryName: input.entryName,
      cause,
    });

  const createLink = input.fileSystem.symlink(target, link).pipe(
    Effect.catchTags({
      PlatformError: (cause): Effect.Effect<void, ClaudeShadowHomeFileSystemError> => {
        if (input.platform !== "win32" || !isWindowsSymlinkPrivilegeError(cause)) {
          return Effect.fail(symlinkError("symlink", cause));
        }
        if (targetIsDirectory) {
          return Effect.tryPromise({
            try: () => NodeFS.promises.symlink(target, link, "junction"),
            catch: (junctionCause) => symlinkError("symlink", junctionCause),
          });
        }
        return input.fileSystem
          .link(target, link)
          .pipe(Effect.mapError((linkCause) => symlinkError("link", linkCause)));
      },
    }),
  );

  if (state._tag === "NotSymlink") {
    if (input.platform === "win32" && !targetIsDirectory) {
      const linkStat = yield* input.fileSystem
        .stat(link)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        linkStat?.type === "File" &&
        targetStat?.type === "File" &&
        Option.isSome(linkStat.ino) &&
        Option.isSome(targetStat.ino) &&
        linkStat.dev === targetStat.dev &&
        linkStat.ino.value === targetStat.ino.value
      ) {
        return;
      }
    }
    return yield* new ClaudeShadowHomeEntryConflictError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      entryName: input.entryName,
      linkPath: link,
      targetPath: target,
    });
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (resolvedExisting !== target) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

const ensureShadowPrivateEntries = Effect.fn("ClaudeHomeLayout.ensureShadowPrivateEntries")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, ClaudeShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    for (const entryName of PROTECTED_PRIVATE_ENTRY_NAMES) {
      const privatePath = path.join(input.effectiveHomePath, entryName);
      const state = yield* readLinkState({ ...input, entryName, linkPath: privatePath });
      if (state._tag === "Symlink") {
        return yield* new ClaudeShadowHomePrivateEntrySymlinkError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          entryName,
          path: privatePath,
        });
      }
    }
  },
);

const SAFE_PROJECT_SEED_KEYS = [
  "hasTrustDialogAccepted",
  "allowedTools",
  "mcpContextUris",
  "disabledMcpjsonServers",
  "enabledMcpjsonServers",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildSeedAccountConfig(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const seeded: Record<string, unknown> = {};
  if (typeof raw.hasCompletedOnboarding === "boolean") {
    seeded.hasCompletedOnboarding = raw.hasCompletedOnboarding;
  }
  if (typeof raw.theme === "string") {
    seeded.theme = raw.theme;
  }
  if (typeof raw.preferredNotifChannel === "string") {
    seeded.preferredNotifChannel = raw.preferredNotifChannel;
  }
  if (isPlainRecord(raw.projects)) {
    const projects: Record<string, unknown> = {};
    for (const [projectPath, projectValue] of Object.entries(raw.projects)) {
      if (!isPlainRecord(projectValue)) continue;
      const entry: Record<string, unknown> = {};
      for (const key of SAFE_PROJECT_SEED_KEYS) {
        if (projectValue[key] !== undefined) entry[key] = projectValue[key];
      }
      if (Object.keys(entry).length > 0) projects[projectPath] = entry;
    }
    if (Object.keys(projects).length > 0) seeded.projects = projects;
  }
  return Object.keys(seeded).length > 0 ? seeded : undefined;
}

function encodeSeedAccountConfig(sourceRaw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceRaw);
  } catch {
    return undefined;
  }
  const seeded = buildSeedAccountConfig(parsed);
  return seeded ? `${JSON.stringify(seeded, null, 2)}\n` : undefined;
}

const seedShadowAccountConfig = Effect.fn("ClaudeHomeLayout.seedShadowAccountConfig")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly seedAccountConfigFrom: string;
  }): Effect.fn.Return<void, ClaudeShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const targetPath = path.join(input.effectiveHomePath, ".claude.json");
    const targetExists = yield* input.fileSystem
      .exists(targetPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (targetExists) return;
    const sourceRaw = yield* input.fileSystem
      .readFileString(input.seedAccountConfigFrom)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (sourceRaw === undefined) return;
    const encoded = encodeSeedAccountConfig(sourceRaw);
    if (encoded === undefined) return;
    yield* atomicWritePrivateFile0600(input.fileSystem, path, targetPath, encoded).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "writeFile",
            path: targetPath,
            entryName: ".claude.json",
            cause,
          }),
      }),
    );
  },
);

export const materializeClaudeShadowHome = Effect.fn("materializeClaudeShadowHome")(function* (
  layout: ClaudeHomeLayout,
  options?: { readonly seedAccountConfigFrom?: string | undefined },
): Effect.fn.Return<void, ClaudeShadowHomeError, FileSystem.FileSystem | Path.Path> {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const [resolvedShared, resolvedEffective] = yield* Effect.all([
    resolveCanonicalPath(fileSystem, path, layout.sharedHomePath),
    resolveCanonicalPath(fileSystem, path, effectiveHomePath),
  ]);
  if (
    isSameOrNestedClaudeHomePath(path, layout.sharedHomePath, effectiveHomePath, platform) ||
    isSameOrNestedClaudeHomePath(path, resolvedShared, resolvedEffective, platform)
  ) {
    return yield* new ClaudeShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
        makeDirectory(path.join(layout.sharedHomePath, directory)),
      ),
    ],
    { concurrency: "unbounded" },
  );

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new ClaudeShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
    [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
    { concurrency: "unbounded" },
  );

  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    if (ALLOWED_SHARED_ENTRY_NAMES.has(entryName)) {
      entries.add(entryName);
    }
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) =>
      !PROTECTED_PRIVATE_ENTRY_NAMES.has(entryName) && !ALLOWED_SHARED_ENTRY_NAMES.has(entryName)
        ? removeDisallowedSharedSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            canonicalSharedHomePath: resolvedShared,
            effectiveHomePath,
            entryName,
          })
        : Effect.void,
    { discard: true },
  );

  yield* Effect.forEach(
    entries,
    (entryName) =>
      ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
        platform,
      }),
    { discard: true },
  );

  yield* ensureShadowPrivateEntries({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });

  if (options?.seedAccountConfigFrom) {
    yield* seedShadowAccountConfig({
      fileSystem,
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
      seedAccountConfigFrom: options.seedAccountConfigFrom,
    });
  }
});
