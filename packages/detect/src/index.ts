/**
 * @opscrew/detect: deterministic repository analysis. Lists project files (gitignore-aware),
 * reads git metadata without a git binary and detects frameworks, app kind, build/start
 * commands, port, environment variables, services (self-hostable and hosted), workers, cron jobs,
 * SQLite files, object storage, builder platform and Docker files, the seed command, the local
 * workspace packages the app's build uses, the site a server-less target publishes (`detectSite`),
 * what a PHP app needs from the PHP it runs on (`detectPhpNeeds`), what decides its PHP runtime
 * (`detectPhpRuntime`), what decides a Python app's server (`detectPythonRuntime`), what decides a
 * Ruby app's server and image (`detectRubyRuntime`) and whether a JavaScript app runs on Bun, Deno
 * or Node.js (`detectJsRuntime`).
 * All paths are repo-relative POSIX paths on every platform.
 */
export { normalizeAppDir } from "./app-dir";
export {
  type CompiledRuntimeSignals,
  type DotnetRuntimeSignals,
  detectCompiledRuntime,
  detectDotnetRuntime,
  detectGoRuntime,
  detectJavaRuntime,
  detectRustRuntime,
  type GoMigrationTool,
  type GoRuntimeSignals,
  type JavaBuildTool,
  type JavaFramework,
  type JavaMigrationTool,
  type JavaRuntimeSignals,
  type RustFramework,
  type RustMigrationTool,
  type RustRuntimeSignals,
  type SpringEmbeddedServer,
} from "./compiled-runtime";
export {
  type DetectOptions,
  detectProject,
  detectProjectDetails,
  type ProjectDetection,
} from "./detect";
export {
  detectElixirRuntime,
  type ElixirAssetTool,
  type ElixirHttpServer,
  type ElixirRuntimeSignals,
  type ElixirVersionSignal,
  type OtpVersionSignal,
  parseMixLock,
  splitElixirOtpVersion,
} from "./elixir-runtime";
export {
  extractEnvReferences,
  isClientExposed,
  isEnvExampleFile,
  isSecretLikely,
  parseEnvExampleKeys,
} from "./env";
export { isExampleValue } from "./examples";
export {
  type ListProjectFilesOptions,
  listProjectFiles,
  MAX_FILE_BYTES,
  type ProjectFileList,
  SKIPPED_DIRECTORIES,
} from "./files";
export { type GitRemote, parseGitRemote, readGitInfo } from "./git";
export {
  type DetectedJsRuntime,
  detectJsRuntime,
  type JsRuntimeMarker,
  type JsRuntimeSignal,
  type JsRuntimeSignals,
} from "./js-runtime";
export { detectPhpNeeds, PHP_8_EXTENSIONS, type PhpNeeds } from "./php-needs";
export {
  detectPhpRuntime,
  type OctaneServer,
  PHP_MINORS,
  type PhpRuntimeSignals,
  type PhpVersionChoice,
  phpMinorFor,
} from "./php-runtime";
export {
  detectPythonRuntime,
  type PythonEntrypoint,
  type PythonRuntimeSignals,
  type PythonServer,
  type PythonWebFramework,
} from "./python-runtime";
export {
  detectRubyRuntime,
  type RubyAssetPipeline,
  type RubyRuntimeSignals,
  type RubyServer,
  type RubyVersionSignal,
} from "./ruby-runtime";
export {
  type CloudflareAdapter,
  type CloudflareFramework,
  detectSite,
  type NextWorkersOption,
  type SiteDetection,
} from "./site";
export {
  BUILT_IN_HEALTH_FILES,
  builtInHealthEndpoint,
  isAppCodeFile,
  type NestGlobalPrefix,
  nestGlobalPrefix,
  nestRoutePath,
} from "./sources";
export {
  detectStatelessIssues,
  type StatelessContext,
  type StatelessIssue,
} from "./stateless";
export { isStorageKeyName, isStorageRegionName, storageCode } from "./storage";
export {
  type DetectTrustedProxyOptions,
  DJANGO_SETTINGS,
  detectTrustedProxy,
  EXPRESS_SAFE_TRUST_PROXY,
  extractBalancedParenArgs,
  inspectDjangoTrustedProxy,
  inspectExpressTrustedProxy,
  inspectLaravelTrustedProxy,
  inspectUvicornStartCommand,
  inspectUvicornTrustedProxy,
  isDockerfilePath,
  isInDir,
  isRootDir,
  MAX_SOURCE_FILES,
  pathDepth,
  SAFE_TRUSTED_PROXY_CIDRS,
  stripComments,
  TEST_FILE,
  type TrustedProxyFinding,
  type TrustedProxyFramework,
  type TrustedProxyState,
  UVICORN_SAFE_FORWARDED_ALLOW_IPS,
} from "./trusted-proxy";
export { type DockerfileUser, dockerfileBase, dockerfileUser } from "./workdir";
