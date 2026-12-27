import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { resolveClaudeHomeLayout } from "./Drivers/ClaudeHomeLayout.ts";

export const resolveManagedClaudeHomeLayout = Effect.fn("resolveManagedClaudeHomeLayout")(
  function* (
    stateDir: string,
    instanceId: ProviderInstanceId,
    config: Pick<ClaudeSettings, "homePath" | "shadowHomePath" | "homeMode">,
    options?: {
      readonly instanceEnvironment?: NodeJS.ProcessEnv | undefined;
      readonly hostEnvironment?: NodeJS.ProcessEnv | undefined;
    },
  ) {
    const path = yield* Path.Path;
    const instanceEnvironment = options?.instanceEnvironment ?? {};
    const hostEnvironment = options?.hostEnvironment ?? {};
    const mergedEnvironment: NodeJS.ProcessEnv = {
      ...hostEnvironment,
      ...instanceEnvironment,
    };
    const hasExplicitInstanceConfigDir =
      config.homePath.trim().length > 0 || Boolean(instanceEnvironment.CLAUDE_CONFIG_DIR?.trim());
    const explicitShadow = config.shadowHomePath.trim();
    const autoShadow =
      instanceId !== "claudeAgent" &&
      config.homeMode === "shadow" &&
      explicitShadow.length === 0 &&
      !hasExplicitInstanceConfigDir;
    return yield* resolveClaudeHomeLayout(
      {
        homePath: config.homePath,
        shadowHomePath: autoShadow
          ? path.join(stateDir, "providers", "claude", instanceId, "shadow")
          : explicitShadow,
      },
      mergedEnvironment,
    );
  },
);
