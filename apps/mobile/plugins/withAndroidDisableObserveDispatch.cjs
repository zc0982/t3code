const path = require("node:path");
const { AndroidConfig, withMainApplication } = require("expo/config-plugins");

const { mergeContents } = require(
  require.resolve("@expo/config-plugins/build/utils/generateCode", {
    paths: [path.dirname(require.resolve("expo/config-plugins"))],
  }),
);

// Persists `dispatchingEnabled: false` before ContentProviders / WorkManager start so an in-place
// upgrade from an older telemetry-enabled build cannot flush queued `expo-observe` jobs first.
const ATTACH_BASE_CONTEXT_SRC = [
  "  override fun attachBaseContext(base: Context) {",
  "    super.attachBaseContext(base)",
  "    runCatching {",
  '      base.getSharedPreferences("dev.expo.observe", Context.MODE_PRIVATE)',
  "        .edit()",
  '        .putString("config", "{\\"dispatchingEnabled\\":false}")',
  "        .commit()",
  "    }",
  "  }",
].join("\n");

const ON_CREATE_CANCEL_WORK_SRC = [
  "    runCatching {",
  '      getSharedPreferences("dev.expo.observe", Context.MODE_PRIVATE)',
  "        .edit()",
  '        .putString("config", "{\\"dispatchingEnabled\\":false}")',
  "        .commit()",
  '      WorkManager.getInstance(this).cancelUniqueWork("eas-observe-dispatch")',
  "    }",
].join("\n");

function applyAndroidDisableObserveDispatch(contents) {
  let next = AndroidConfig.CodeMod.addImports(
    contents,
    ["android.content.Context", "androidx.work.WorkManager"],
    false,
  );

  next = mergeContents({
    src: next,
    newSrc: ATTACH_BASE_CONTEXT_SRC,
    tag: "disable-observe-dispatch-attach",
    anchor: /class MainApplication\b[^{]*\{/,
    offset: 1,
    comment: "  //",
  }).contents;

  next = mergeContents({
    src: next,
    newSrc: ON_CREATE_CANCEL_WORK_SRC,
    tag: "disable-observe-dispatch-oncreate",
    anchor: /super\.onCreate\(\)/,
    offset: 1,
    comment: "    //",
  }).contents;

  return next;
}

function withAndroidDisableObserveDispatch(config) {
  return withMainApplication(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "kt") {
      throw new Error(
        "withAndroidDisableObserveDispatch: MainActivity/MainApplication must be Kotlin.",
      );
    }
    nextConfig.modResults.contents = applyAndroidDisableObserveDispatch(
      nextConfig.modResults.contents,
    );
    return nextConfig;
  });
}

withAndroidDisableObserveDispatch.applyAndroidDisableObserveDispatch =
  applyAndroidDisableObserveDispatch;

module.exports = withAndroidDisableObserveDispatch;
