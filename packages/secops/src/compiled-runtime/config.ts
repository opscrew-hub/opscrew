/**
 * Feature 088's static SecOps checks for Java/Kotlin, Go, Rust, and .NET runtime configurations
 * (T8806): inspects Dockerfiles (multi-stage final chain), shell start scripts, JVM config files
 * (`application*.properties`, `application*.yml`/`yaml`), and .NET config files
 * (`appsettings*.json`) for:
 *
 * - `compiled-runtime/jvm-jdwp-enabled` (high): JDWP remote debug agent (`-agentlib:jdwp`,
 *   `-Xrunjdwp`) in final-stage ENV or effective CMD/ENTRYPOINT, start scripts, or container env,
 *   or exposed JDWP debug port `5005` in a Java Dockerfile (unless `appPort === 5005`);
 * - `compiled-runtime/jvm-jmx-exposed` (high; downgraded to medium when both
 *   `authenticate=true` and `ssl=true` are explicitly set): remote/unauthenticated/unencrypted JMX
 *   (`com.sun.management.jmxremote`, `jmxremote.authenticate=false`, `jmxremote.ssl=false`,
 *   `jmxremote.port`, `jmxremote.rmi.port`, `jmxremote.local.only=false`, or exposed JMX ports);
 * - `compiled-runtime/dotnet-development-env` (high): `ASPNETCORE_ENVIRONMENT=Development` or
 *   `DOTNET_ENVIRONMENT=Development` in final-stage Dockerfile ENV, effective CMD/ENTRYPOINT,
 *   start scripts, container env, or production `appsettings*.json`;
 * - `compiled-runtime/sdk-in-final-stage` (high): build SDKs or compilers (`jdk`, `maven`,
 *   `gradle`, `golang`, `rust`, `cargo`, `dotnet/sdk`) as the base image or installed in the
 *   final runtime stage chain of a Dockerfile (builder stages outside the final chain are safe);
 * - `compiled-runtime/config-hardcoded-secret` (high): plaintext secrets hardcoded in production
 *   `application.properties` / `application.yml` / `appsettings.json` (never prints secret values,
 *   Constitution IV);
 * - `compiled-runtime/config-unparseable` (medium): production YAML or JSON config that could not
 *   be parsed cleanly (never fails open silently).
 */
import type { Finding, FindingCategory } from "@opscrew/contracts";
import { isMap, isPair, isScalar, isSeq, LineCounter, parseAllDocuments } from "yaml";
import { envPairs, parseDockerfile, shellWords } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import {
  commandWords,
  finalChain,
  isDockerfile,
  isScript,
  type Stage,
  type StartFile,
  scriptLines,
  stagesOf,
  type Where,
} from "../scan/start-commands";
import { basename, isPlaceholderValue, isTestFile, lineLocator, splitLines } from "../scan/text";

/** Languages covered by feature 088's compiled & JVM/CLR SecOps checks. */
export type CompiledRuntimeLanguage = "java" | "go" | "rust" | "dotnet";

/** A file the compiled-runtime SecOps checks inspect. */
export interface CompiledRuntimeFile extends StartFile {
  /**
   * `dockerfile`: read as a Dockerfile whatever its filename (e.g. `docker/prod`).
   * Findings report the file's own path.
   */
  kind?: "dockerfile";
}

/** Input to {@link checkCompiledRuntimeConfig}. */
export interface CompiledRuntimeConfigInput {
  /** Runtime language when known; narrows port-only heuristics when set. */
  language?: CompiledRuntimeLanguage;
  /**
   * The application's own HTTP listening port when known. Excluded from canonical JDWP/JMX
   * port-only heuristics (`5005`, `1099`, `9010`, `9999`) so legitimate Java web apps listening
   * on those ports are not blocked; explicit `jmxremote.port` values remain authoritative.
   */
  appPort?: number;
  /** Dockerfiles, `*.sh` start scripts, JVM `application.*`, and .NET `appsettings*.json` files. */
  files: readonly CompiledRuntimeFile[];
  /** Container environment besides the Dockerfile's `ENV` (non-secret values only). */
  env?: Readonly<Record<string, string>>;
}

const SOURCE = "opscrew-compiled-runtime";

interface Hit extends Where {
  rule: string;
  severity: "high" | "medium";
  category?: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** Fixed non-secret label hashed into the finding id; never raw secret text. */
  match: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `compiled-runtime/${hit.rule}`,
    title: hit.title,
    severity: hit.severity,
    category: hit.category ?? "config",
    file: hit.file,
    line: hit.line,
    description: hit.description,
    remediation: hit.remediation,
    source: SOURCE,
    rawMatch: hit.match,
  });
}

// ---------------------------------------------------------------------------------------------
// Classifiers and helpers

const JDWP_PATTERN = /-agentlib:jdwp\b|-Xrunjdwp\b/i;
const JMX_INSECURE_AUTH_SSL =
  /com\.sun\.management\.jmxremote\.(?:authenticate|ssl)\s*=\s*false\b/i;
const JMX_AUTH_TRUE = /com\.sun\.management\.jmxremote\.authenticate\s*=\s*true\b/i;
const JMX_SSL_TRUE = /com\.sun\.management\.jmxremote\.ssl\s*=\s*true\b/i;
const JMX_REMOTE_PORT = /com\.sun\.management\.jmxremote(?:\.rmi)?\.port\s*=\s*(\d+)/gi;
const JMX_LOCAL_ONLY_FALSE = /com\.sun\.management\.jmxremote\.local\.only\s*=\s*false\b/i;
const JMX_LOCAL_ONLY_TRUE = /com\.sun\.management\.jmxremote\.local\.only\s*=\s*true\b/i;
const JMX_BARE_FLAG = /(?:^|[\s"'])-Dcom\.sun\.management\.jmxremote(?=$|[\s"'=])/i;
const JMX_ANY = /com\.sun\.management\.jmxremote/i;

const CANONICAL_JDWP_PORTS = new Set(["5005"]);
const CANONICAL_JMX_PORTS = new Set(["1099", "9010", "9999"]);

const DOTNET_ENV_NAMES = new Set(["ASPNETCORE_ENVIRONMENT", "DOTNET_ENVIRONMENT"]);

const isJavaProperties = (path: string) =>
  /(?:^|\/)(?:application|bootstrap)(?:-[^/]+)?\.properties$/i.test(path);
const isJavaYaml = (path: string) =>
  /(?:^|\/)(?:application|bootstrap)(?:-[^/]+)?\.ya?ml$/i.test(path);
const isJavaDevOrTestConfig = (path: string) =>
  /(?:^|\/)(?:application|bootstrap)-(?:dev|development|local|test|testing)(?:[-.][^/]+)?\.(?:properties|ya?ml)$/i.test(
    path,
  );
const isDotnetAppSettings = (path: string) => /(?:^|\/)appsettings(?:\.[^/]+)?\.json$/i.test(path);
const isDotnetDevOrTestSettings = (path: string) =>
  /(?:^|\/)appsettings\.(?:development|dev|local|test|testing)(?:\.[^/]+)?\.json$/i.test(path);
const isProcfile = (path: string) => basename(path).toLowerCase() === "procfile";

/** Strips unquoted `# ...` comments from a single shell line. */
function stripShellComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote !== undefined) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Strips outer matching quotes from an env or property value. */
function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Returns 1-based line numbers of every `FROM` instruction, aligned 1:1 with `stagesOf`. */
function stageFromLines(text: string): number[] {
  return parseDockerfile(text)
    .filter((instruction) => instruction.keyword === "FROM")
    .map((instruction) => instruction.line);
}

/** True when a Dockerfile clearly belongs to a Java/Kotlin workload. */
function isJavaDockerfile(stages: readonly Stage[]): boolean {
  for (const stage of stages) {
    if (
      /(?:^|\/)(?:java\d*|openjdk|eclipse-temurin|amazoncorretto|maven|gradle|graalvm|adoptopenjdk|sapmachine|zulu-openjdk|liberica-openjdk|semeru-runtimes)(?:[:@/-]|$)/i.test(
        stage.image,
      )
    ) {
      return true;
    }
    for (const { keyword, args } of stage.instructions) {
      if (
        (keyword === "CMD" || keyword === "ENTRYPOINT") &&
        /(?:^|[\s/"',[])(?:java\b|\.jar\b)/i.test(args)
      ) {
        return true;
      }
      if (
        keyword === "ENV" &&
        /\b(?:JAVA_TOOL_OPTIONS|JAVA_OPTS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|SPRING_)\b/.test(args)
      ) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// SDK / compiler detection in final runtime stage

interface SdkMatch {
  kind: string;
  label: string;
}

const JDK_REPOS =
  /(?:^|\/)(?:openjdk|eclipse-temurin|amazoncorretto|adoptopenjdk|sapmachine|zulu-openjdk|liberica-openjdk|semeru-runtimes|java)$/;
const JRE_TAG = /(?:^|[-_.])jre(?:[-_.]|$)/;

/** Identifies build SDK or compiler base images that should never be shipped as a runtime base. */
function detectSdkBaseImage(rawImage: string): SdkMatch | undefined {
  const cleaned = rawImage.trim().toLowerCase();
  if (cleaned === "" || cleaned === "scratch" || cleaned.startsWith("$")) return undefined;
  const withoutDigest = cleaned.split("@")[0] ?? cleaned;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  const hasTag = lastColon > lastSlash;
  const repo = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest;
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : "";

  // Distroless images (`gcr.io/distroless/java21-debian12:nonroot`, `static`, `base`, `cc`) are
  // hardened zero-shell runtime bases, never build SDKs.
  if (/(?:^|\/)distroless\//.test(repo)) return undefined;

  if (/(?:^|\/)maven$/.test(repo)) return { kind: "maven", label: "Maven build image" };
  if (/(?:^|\/)gradle$/.test(repo)) return { kind: "gradle", label: "Gradle build image" };
  if (/graalvm|native-image/.test(repo) && !JRE_TAG.test(tag)) {
    return { kind: "jdk", label: "GraalVM/JDK build image" };
  }
  if (JDK_REPOS.test(repo)) {
    return JRE_TAG.test(tag) ? undefined : { kind: "jdk", label: "JDK image" };
  }
  if (
    (/(?:^|[-_/.])jdk(?:[-_/.]|$)/.test(repo) || /(?:^|[-_.])jdk(?:[-_.]|$)/.test(tag)) &&
    !JRE_TAG.test(tag)
  ) {
    return { kind: "jdk", label: "JDK image" };
  }
  if (/(?:^|\/)golang$/.test(repo)) return { kind: "golang", label: "Go compiler image" };
  if (/(?:^|\/)rust$/.test(repo)) return { kind: "rust", label: "Rust compiler image" };
  if (/(?:^|\/)cargo-chef$/.test(repo)) {
    return { kind: "cargo", label: "Rust cargo-chef build image" };
  }
  if (/(?:^|\/)dotnet\/sdk$/.test(repo)) return { kind: "dotnet/sdk", label: ".NET SDK image" };
  return undefined;
}

/** Exact-token package matchers for build SDK/compiler installs (prevents URL & substring false positives). */
const SDK_PACKAGE_PATTERNS: readonly [pattern: RegExp, kind: string, label: string][] = [
  [
    /^(?:openjdk-?\d+-jdk(?:-headless)?|openjdk\d+|default-jdk(?:-headless)?|java-\d+-openjdk-devel|temurin-\d+-jdk|java-\d+-amazon-corretto-devel|msopenjdk-\d+)$/i,
    "jdk",
    "JDK package",
  ],
  [/^maven$/i, "maven", "Maven package"],
  [/^gradle$/i, "gradle", "Gradle package"],
  [/^(?:golang|golang-go|golang-\d+\.\d+(?:-go)?|go)$/i, "golang", "Go compiler package"],
  [/^(?:rustc|cargo)$/i, "rust", "Rust/Cargo compiler package"],
  [/^(?:dotnet-sdk(?:-\d+\.\d+)?|dotnet\d+-sdk)$/i, "dotnet/sdk", ".NET SDK package"],
];

const PKG_MANAGERS: Readonly<Record<string, string>> = {
  "apt-get": "install",
  apt: "install",
  dnf: "install",
  yum: "install",
  microdnf: "install",
  zypper: "install",
  apk: "add",
};

/** Splits a shell `RUN` command into segments separated by unquoted `&&`, `||`, `;`, `|`, or newlines. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    const next = command[i + 1];
    if (quote !== undefined) {
      current += ch;
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += next;
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      current += ch + next;
      i++;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") segments.push(current.trim());
  return segments;
}

/** Package-manager options that consume the following word as their argument. */
const PKG_OPT_WITH_ARG = new Set([
  "-t",
  "--target-release",
  "-o",
  "--option",
  "-c",
  "--config-file",
  "--repository",
  "-X",
  "--virtual",
  "--setopt",
  "--enablerepo",
  "--disablerepo",
  "--releasever",
]);

/** Strips package version/repo suffixes (`openjdk21=21.0.1`, `maven@community`, `golang>=1.24`). */
function normalizePackageName(token: string): string {
  return token.replace(/(?:[=~<>@].*|\/.*)$/, "");
}

/** Checks one tokenized command invocation (`argv`) for a package-manager install of an SDK/compiler. */
function checkPkgManagerTokens(words: readonly string[]): SdkMatch | undefined {
  let idx = 0;
  // Skip leading env assignments (`DEBIAN_FRONTEND=noninteractive`) and `sudo` / `env`.
  while (idx < words.length) {
    const w = words[idx] as string;
    if (/^[A-Za-z_]\w*=/.test(w) || w === "sudo" || w === "env") {
      idx++;
      continue;
    }
    break;
  }
  const cmd = basename(words[idx] ?? "").toLowerCase();
  const expectedSubcmd = PKG_MANAGERS[cmd];
  if (expectedSubcmd === undefined) return undefined;

  // Locate the install/add subcommand, skipping leading options.
  let subIdx = -1;
  for (let i = idx + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (w.startsWith("-")) {
      if (PKG_OPT_WITH_ARG.has(w)) i++;
      continue;
    }
    if (w.toLowerCase() === expectedSubcmd) {
      subIdx = i;
    }
    break;
  }
  if (subIdx < 0) return undefined;

  // Inspect ONLY the package arguments following `install` / `add`.
  for (let i = subIdx + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (w.startsWith("-")) {
      if (PKG_OPT_WITH_ARG.has(w)) i++;
      continue;
    }
    const pkg = normalizePackageName(w);
    if (pkg === "" || pkg.startsWith(".")) continue;
    for (const [pattern, kind, label] of SDK_PACKAGE_PATTERNS) {
      if (pattern.test(pkg)) return { kind, label };
    }
  }
  return undefined;
}

/** Detects build SDK/compiler installations inside a final-stage `RUN` command (shell or exec form). */
function detectSdkInstall(args: string): SdkMatch | undefined {
  if (/sh\.rustup\.rs|\brustup-init\b/i.test(args)) {
    return { kind: "rust", label: "Rustup toolchain installer" };
  }
  const trimmed = args.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        const argv = parsed as string[];
        const direct = checkPkgManagerTokens(argv);
        if (direct !== undefined) return direct;
        // Exec-form shell wrapper: `["sh", "-c", "apt-get install -y maven"]`
        const cIndex = argv.findIndex((w) => /^-[a-z]*c[a-z]*$/i.test(w));
        if (cIndex >= 0 && typeof argv[cIndex + 1] === "string") {
          for (const segment of splitShellSegments(argv[cIndex + 1] as string)) {
            const match = checkPkgManagerTokens(shellWords(segment));
            if (match !== undefined) return match;
          }
        }
        return undefined;
      }
    } catch {
      // Not valid JSON exec form: fall through to shell-form parsing.
    }
  }
  for (const segment of splitShellSegments(args)) {
    const match = checkPkgManagerTokens(shellWords(segment));
    if (match !== undefined) return match;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// JVM flag analysis (JDWP & JMX)

function checkJvmFlagsText(
  text: string,
  where: Where,
  contextLabel: string,
  hits: Hit[],
  discoveredJmxPorts: Map<string, "high" | "medium">,
): void {
  if (JDWP_PATTERN.test(text)) {
    hits.push({
      rule: "jvm-jdwp-enabled",
      severity: "high",
      category: "exposure",
      title: `JVM JDWP remote debugging is enabled (${contextLabel})`,
      description: `${contextLabel} enables the JDWP debug agent (-agentlib:jdwp / -Xrunjdwp). Anyone who can reach the debug port can execute arbitrary code inside the JVM without authentication.`,
      remediation:
        "Remove -agentlib:jdwp and -Xrunjdwp from production Dockerfiles, environment variables, and start scripts.",
      ...where,
      match: `jvm-jdwp-${contextLabel}`,
    });
  }

  if (!JMX_ANY.test(text)) return;

  const insecureAuthOrSsl = JMX_INSECURE_AUTH_SSL.test(text);
  const authenticatedAndEncrypted =
    !insecureAuthOrSsl && JMX_AUTH_TRUE.test(text) && JMX_SSL_TRUE.test(text);
  const portSeverity: "high" | "medium" = authenticatedAndEncrypted ? "medium" : "high";

  // Record any explicit JMX port with its effective severity so EXPOSE inherits auth+SSL downgrade.
  for (const match of text.matchAll(JMX_REMOTE_PORT)) {
    if (match[1]) {
      const prev = discoveredJmxPorts.get(match[1]);
      discoveredJmxPorts.set(
        match[1],
        prev === "high" || portSeverity === "high" ? "high" : "medium",
      );
    }
  }

  const remotePort = new RegExp(JMX_REMOTE_PORT.source, "i").test(text);
  const localOnlyFalse = JMX_LOCAL_ONLY_FALSE.test(text);
  const localOnlyTrue = JMX_LOCAL_ONLY_TRUE.test(text);
  const bareFlag = JMX_BARE_FLAG.test(text);

  if (insecureAuthOrSsl || remotePort || localOnlyFalse || (bareFlag && !localOnlyTrue)) {
    hits.push({
      rule: "jvm-jmx-exposed",
      severity: portSeverity,
      category: "exposure",
      title: insecureAuthOrSsl
        ? `JVM JMX remote management disables authentication or SSL (${contextLabel})`
        : authenticatedAndEncrypted
          ? `JVM JMX remote management is enabled with authentication and SSL (${contextLabel})`
          : `JVM JMX remote management is enabled (${contextLabel})`,
      description: insecureAuthOrSsl
        ? `${contextLabel} configures com.sun.management.jmxremote with authenticate=false or ssl=false, allowing unauthenticated remote MBean access and arbitrary code execution.`
        : authenticatedAndEncrypted
          ? `${contextLabel} enables remote JMX management with authentication and SSL. Prefer Prometheus/OpenTelemetry metrics over an internal endpoint so JMX ports stay closed.`
          : `${contextLabel} enables remote JMX management (com.sun.management.jmxremote), exposing an administrative attack surface in production.`,
      remediation:
        "Remove com.sun.management.jmxremote flags from production runtime configuration and use Prometheus/OpenTelemetry metrics over an internal endpoint instead.",
      ...where,
      match: `jvm-jmx-${contextLabel}`,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Dockerfile checks

function checkDockerfile(
  path: string,
  content: string,
  language: CompiledRuntimeLanguage | undefined,
  appPort: number | undefined,
): Hit[] {
  const hits: Hit[] = [];
  const stages = stagesOf(content);
  if (stages.length === 0) return hits;

  const fromLines = stageFromLines(content);
  const chain = finalChain(stages);
  const rootStage = chain[0];
  const javaContext = language === "java" || isJavaDockerfile(stages);
  const appPortStr = appPort === undefined ? undefined : String(appPort);

  // 1. Build SDK / compiler base image in the final stage chain.
  if (rootStage !== undefined) {
    const rootIndex = stages.indexOf(rootStage);
    const sdk = detectSdkBaseImage(rootStage.image);
    if (sdk !== undefined) {
      hits.push({
        rule: "sdk-in-final-stage",
        severity: "high",
        category: "config",
        title: `Final runtime stage uses a build SDK/compiler image (${sdk.kind}) in ${path}`,
        description: `${path} uses ${sdk.label} (${rootStage.image}) as the base of the final runtime stage, shipping compilers and build toolchains into production instead of a minimal distroless or chiseled runtime.`,
        remediation:
          "Use a multi-stage Dockerfile that compiles in a builder stage and copies only the built artifact into a minimal runtime stage (distroless or .NET chiseled).",
        file: path,
        line: fromLines[rootIndex],
        match: `dockerfile-sdk-base-${sdk.kind}`,
      });
    }
  }

  // 2. Effective ENV, effective last ENTRYPOINT/CMD, RUN SDK installs, and EXPOSE across finalChain.
  const effectiveEnv = new Map<string, { value: string; line: number }>();
  const discoveredJmxPorts = new Map<string, "high" | "medium">();
  let effectiveEntrypoint: { args: string; line: number } | undefined;
  let effectiveCmd: { args: string; line: number } | undefined;
  const exposedEntries: { ports: string[]; line: number }[] = [];

  for (const stage of chain) {
    let stageCmdSet = false;
    for (const { keyword, args, line } of stage.instructions) {
      if (keyword === "ENV") {
        for (const [name, value] of envPairs(keyword, args)) {
          effectiveEnv.set(name, { value: unquote(value ?? ""), line });
        }
      } else if (keyword === "RUN") {
        const installed = detectSdkInstall(args);
        if (installed !== undefined) {
          hits.push({
            rule: "sdk-in-final-stage",
            severity: "high",
            category: "config",
            title: `Final runtime stage installs build SDK/compiler (${installed.kind}) in ${path}`,
            description: `${path} installs ${installed.label} in the final runtime stage, leaving compilers and build tools inside the production container image.`,
            remediation:
              "Move compiler and SDK installation to a dedicated builder stage and copy only the compiled output into the runtime stage.",
            file: path,
            line,
            match: `dockerfile-sdk-run-${installed.kind}`,
          });
        }
      } else if (keyword === "ENTRYPOINT") {
        effectiveEntrypoint = { args, line };
        // Docker semantics: a child-stage ENTRYPOINT clears a CMD inherited from a parent stage,
        // but within the same stage CMD and ENTRYPOINT may appear in either order.
        if (!stageCmdSet) effectiveCmd = undefined;
      } else if (keyword === "CMD") {
        effectiveCmd = { args, line };
        stageCmdSet = true;
      } else if (keyword === "EXPOSE") {
        exposedEntries.push({
          ports: shellWords(args).map((w) => w.split("/")[0] ?? ""),
          line,
        });
      }
    }
  }

  for (const [label, entry] of [
    ["ENTRYPOINT", effectiveEntrypoint],
    ["CMD", effectiveCmd],
  ] as const) {
    if (entry === undefined) continue;
    const words = commandWords(entry.args);
    const joined = words.join(" ");
    checkJvmFlagsText(
      joined,
      { file: path, line: entry.line },
      `${path} ${label}`,
      hits,
      discoveredJmxPorts,
    );
    checkDotnetDevInCommand(words, { file: path, line: entry.line }, `${path} ${label}`, hits);
  }

  for (const [name, entry] of effectiveEnv) {
    if (DOTNET_ENV_NAMES.has(name) && entry.value.toLowerCase() === "development") {
      hits.push({
        rule: "dotnet-development-env",
        severity: "high",
        category: "config",
        title: `${name}=Development is set in ${path}`,
        description: `${path} sets ${name}=Development in the final runtime stage, enabling detailed exception pages, developer diagnostics, and relaxed security defaults in production.`,
        remediation: `Set ${name}=Production (or remove the Development override) in ${path}.`,
        file: path,
        line: entry.line,
        match: `dockerfile-env-${name}-Development`,
      });
    }
    checkJvmFlagsText(
      entry.value,
      { file: path, line: entry.line },
      `${path} ENV ${name}`,
      hits,
      discoveredJmxPorts,
    );
  }

  // 3. Exposed JDWP / JMX ports across the final stage chain.
  for (const { ports, line } of exposedEntries) {
    for (const port of ports) {
      if (javaContext && CANONICAL_JDWP_PORTS.has(port) && port !== appPortStr) {
        hits.push({
          rule: "jvm-jdwp-enabled",
          severity: "high",
          category: "exposure",
          title: `JDWP debug port ${port} is exposed in ${path}`,
          description: `${path} exposes port ${port} (the standard JVM JDWP debug port) in the final runtime stage.`,
          remediation: `Remove EXPOSE ${port} and ensure JDWP debugging is disabled in production.`,
          file: path,
          line,
          match: `dockerfile-EXPOSE-jdwp-${port}`,
        });
      }
      const discoveredSeverity = discoveredJmxPorts.get(port);
      if (
        discoveredSeverity !== undefined ||
        (javaContext && CANONICAL_JMX_PORTS.has(port) && port !== appPortStr)
      ) {
        hits.push({
          rule: "jvm-jmx-exposed",
          severity: discoveredSeverity ?? "high",
          category: "exposure",
          title: `JVM JMX port ${port} is exposed in ${path}`,
          description: `${path} exposes JMX management port ${port} in the final runtime stage.`,
          remediation: `Remove EXPOSE ${port} and disable remote JMX in production.`,
          file: path,
          line,
          match: `dockerfile-EXPOSE-jmx-${port}`,
        });
      }
    }
  }

  return hits;
}

/** Detects `ASPNETCORE_ENVIRONMENT=Development`, `DOTNET_ENVIRONMENT=Development`, or `--environment Development`. */
function checkDotnetDevInCommand(
  words: readonly string[],
  where: Where,
  contextLabel: string,
  hits: Hit[],
): void {
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    const eq = /^(ASPNETCORE_ENVIRONMENT|DOTNET_ENVIRONMENT)=(.+)$/i.exec(word);
    if (eq?.[1] && unquote(eq[2] ?? "").toLowerCase() === "development") {
      const envName = eq[1].toUpperCase();
      hits.push({
        rule: "dotnet-development-env",
        severity: "high",
        category: "config",
        title: `${envName}=Development is set in ${contextLabel}`,
        description: `${contextLabel} runs .NET with ${envName}=Development, exposing developer exception pages and diagnostics in production.`,
        remediation: `Set ${envName}=Production instead of Development in ${contextLabel}.`,
        ...where,
        match: `cmd-${envName}-Development`,
      });
      continue;
    }
    if (
      /^--environment=development$/i.test(word) ||
      (word.toLowerCase() === "--environment" &&
        unquote(words[i + 1] ?? "").toLowerCase() === "development")
    ) {
      hits.push({
        rule: "dotnet-development-env",
        severity: "high",
        category: "config",
        title: `.NET --environment Development is set in ${contextLabel}`,
        description: `${contextLabel} starts the .NET application with --environment Development, enabling developer exception pages in production.`,
        remediation: `Remove --environment Development (or pass --environment Production) in ${contextLabel}.`,
        ...where,
        match: "cmd-dotnet-environment-Development",
      });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Shell script checks

function checkShellScript(path: string, content: string): Hit[] {
  const hits: Hit[] = [];
  const jmxPorts = new Map<string, "high" | "medium">();
  for (const { text, line } of scriptLines(content)) {
    const code = stripShellComment(text).trim();
    if (code === "") continue;
    checkJvmFlagsText(code, { file: path, line }, path, hits, jmxPorts);
    const words = shellWords(code).filter((w) => w !== "export");
    checkDotnetDevInCommand(words, { file: path, line }, path, hits);
  }
  return hits;
}

function checkProcfile(path: string, content: string): Hit[] {
  const hits: Hit[] = [];
  const jmxPorts = new Map<string, "high" | "medium">();
  for (const [index, rawLine] of splitLines(content).entries()) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^[A-Za-z0-9_-]+\s*:\s*(.+)$/.exec(trimmed);
    const command = stripShellComment(match?.[1] ?? trimmed).trim();
    if (command === "") continue;
    const line = index + 1;
    checkJvmFlagsText(command, { file: path, line }, path, hits, jmxPorts);
    checkDotnetDevInCommand(shellWords(command), { file: path, line }, path, hits);
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Hardcoded secrets in JVM & .NET production configs (FR-8804, Constitution IV)

const DEV_LITERAL_VALUES = new Set([
  "password",
  "postgres",
  "secret",
  "root",
  "admin",
  "pass",
  "test",
  "mysql",
  "redis",
  "user",
  "guest",
  "dev",
  "local",
  "none",
  "null",
  "true",
  "false",
]);

/** Non-secret metadata suffixes that should never trigger secret detection. */
const NON_SECRET_KEY_SUFFIX =
  /(?:^|[._-])(?:encoder|min[-_]?length|max[-_]?length|expiration|expires?|ttl|timeout|interval|header|prefix|suffix|file|path|name|claim|issuer|audience|enabled|disabled|required|type|algorithm|alg|mode|count|size|strategy|format|policy|version|length|retries?|attempts?)$/i;

/** Key segments that denote a credential or signing secret. */
const SECRET_KEY_SEGMENT =
  /(?:^|[._-])(?:password|passwd|pwd|secret|secret[-_]?key|api[-_]?key|apikey|access[-_]?key|private[-_]?key|signing[-_]?key|client[-_]?secret|jwt[-_]?secret|auth[-_]?token|access[-_]?token|api[-_]?token|bearer[-_]?token|token)$/i;

function isSecretKeyName(keyPath: string): boolean {
  const leaf = keyPath.split(".").at(-1) ?? keyPath;
  if (NON_SECRET_KEY_SUFFIX.test(leaf)) return false;
  return SECRET_KEY_SEGMENT.test(leaf) || SECRET_KEY_SEGMENT.test(keyPath);
}

/**
 * Checks whether a config value contains a hardcoded literal secret rather than an empty string,
 * a pure env placeholder (`${VAR}` / `${VAR:}` / `%VAR%`), or a placeholder/dev default.
 * Never returns secret text — callers only test truthiness.
 */
function hasHardcodedSecretLiteral(raw: string): boolean {
  const value = unquote(raw);
  if (value === "") return false;
  // Pure `${ENV_VAR}` or `${ENV_VAR:}` reference without a non-empty fallback
  const springRef = /^\$\{([A-Za-z0-9_.-]+)(?::(.*))?\}$/.exec(value);
  if (springRef !== null) {
    const fallback = (springRef[2] ?? "").trim();
    if (fallback === "") return false;
    return isRealSecretLiteral(fallback);
  }
  // Pure `$ENV_VAR` or `%ENV_VAR%`
  if (/^\$[A-Za-z_]\w*$|^%[A-Za-z_]\w*%$/.test(value)) return false;
  return isRealSecretLiteral(value);
}

function isRealSecretLiteral(value: string): boolean {
  if (value.length < 6) return false;
  if (DEV_LITERAL_VALUES.has(value.toLowerCase())) return false;
  if (isPlaceholderValue(value, 6)) return false;
  return true;
}

/** True when a JDBC/DB connection string embeds a hardcoded non-placeholder password. */
function connectionStringHasSecret(raw: string): boolean {
  const value = unquote(raw);
  if (value === "") return false;
  // .NET / ADO.NET / JDBC key=value segments: `Password=...;` or `Pwd=...;`
  const kvMatch = /(?:^|[;&?])(?:password|pwd)\s*=\s*([^;&\s]+)/i.exec(value);
  if (kvMatch?.[1] !== undefined && hasHardcodedSecretLiteral(kvMatch[1])) {
    return true;
  }
  // URI credentials (including `jdbc:mysql://user:pass@host` and `jdbc:postgresql://...`)
  const uriMatch = /^(?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/[^/@:\s]+:([^/@\s]+)@/i.exec(value);
  if (uriMatch?.[1] !== undefined && hasHardcodedSecretLiteral(uriMatch[1])) {
    return true;
  }
  return false;
}

function secretHit(path: string, line: number | undefined, keyPath: string): Hit {
  return {
    rule: "config-hardcoded-secret",
    severity: "high",
    category: "secret",
    title: `Hardcoded secret in ${path} (${keyPath})`,
    description: `${path} sets "${keyPath}" to a literal value instead of reading it from an environment variable or secret store.`,
    remediation: `Remove the literal value for "${keyPath}" from ${path}, load it from an environment variable at runtime, and rotate the exposed credential.`,
    file: path,
    ...(line === undefined ? {} : { line }),
    match: `config-secret-${basename(path)}-${keyPath}`,
  };
}

function unparseableHit(path: string, line: number | undefined, format: "YAML" | "JSON"): Hit {
  return {
    rule: "config-unparseable",
    severity: "medium",
    category: "config",
    title: `Could not parse production ${format} config ${path}`,
    description: `${path} is not valid ${format}, so OpsCrew could not fully verify it for hardcoded secrets or Development settings.`,
    remediation: `Fix the ${format} syntax error in ${path} and re-run \`opscrew design\` so static security checks can verify it.`,
    file: path,
    ...(line === undefined ? {} : { line }),
    match: `config-unparseable-${basename(path)}`,
  };
}

function scalarToCheckableString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function checkJavaPropertiesFile(path: string, content: string): Hit[] {
  if (isTestFile(path) || isJavaDevOrTestConfig(path)) return [];
  const hits: Hit[] = [];
  for (const [index, rawLine] of splitLines(content).entries()) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
    const sep = /[:=]/.exec(trimmed);
    if (sep === null || sep.index === 0) continue;
    const key = trimmed.slice(0, sep.index).trim();
    const val = trimmed.slice(sep.index + 1).trim();
    const line = index + 1;
    if (isSecretKeyName(key) && hasHardcodedSecretLiteral(val)) {
      hits.push(secretHit(path, line, key));
    } else if (
      /(?:^|\.)(?:url|uri|connection-?string)$/i.test(key) &&
      connectionStringHasSecret(val)
    ) {
      hits.push(secretHit(path, line, key));
    }
  }
  return hits;
}

const DEV_PROFILE_TOKEN = /^(?:dev|development|local|test|testing)$/i;

/**
 * True when a Spring profile expression (`spring.config.activate.on-profile` or legacy
 * `spring.profiles`) targets ONLY dev/test/local profiles (never negated `!dev` or `dev | prod`).
 */
function isDevOnlySpringProfile(raw: string): boolean {
  const expr = raw.trim();
  if (expr === "" || expr.includes("!")) return false;
  const tokens = expr
    .split(/[,|&()\s]+/)
    .map((t) => t.trim())
    .filter((t) => t !== "");
  return tokens.length > 0 && tokens.every((token) => DEV_PROFILE_TOKEN.test(token));
}

/** Reads `spring.config.activate.on-profile` or legacy `spring.profiles` from a YAML document AST. */
function yamlDocumentProfile(root: unknown): string | undefined {
  if (!isMap(root)) return undefined;
  const getMapKey = (map: unknown, key: string): unknown => {
    if (!isMap(map)) return undefined;
    for (const item of map.items) {
      if (isPair(item) && isScalar(item.key) && String(item.key.value ?? "").trim() === key) {
        return item.value;
      }
    }
    return undefined;
  };
  const readStringOrList = (node: unknown): string | undefined => {
    if (isScalar(node) && typeof node.value === "string") return node.value;
    if (isSeq(node)) {
      const parts: string[] = [];
      for (const item of node.items) {
        if (isScalar(item) && typeof item.value === "string") parts.push(item.value);
      }
      return parts.length > 0 ? parts.join(",") : undefined;
    }
    return undefined;
  };

  // Dotted top-level keys
  const dotted =
    readStringOrList(getMapKey(root, "spring.config.activate.on-profile")) ??
    readStringOrList(getMapKey(root, "spring.profiles"));
  if (dotted !== undefined) return dotted;

  const spring = getMapKey(root, "spring");
  if (!isMap(spring)) return undefined;
  const legacy = readStringOrList(getMapKey(spring, "profiles"));
  const config = getMapKey(spring, "config");
  const activate = isMap(config) ? getMapKey(config, "activate") : undefined;
  const onProfile = isMap(activate)
    ? readStringOrList(getMapKey(activate, "on-profile"))
    : undefined;
  return onProfile ?? legacy;
}

function checkJavaYamlFile(path: string, content: string): Hit[] {
  if (isTestFile(path) || isJavaDevOrTestConfig(path)) return [];
  const hits: Hit[] = [];
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(content, { lineCounter });
  let reportedUnparseable = false;

  for (const doc of docs) {
    if (doc.errors.length > 0) {
      if (!reportedUnparseable) {
        reportedUnparseable = true;
        const errLine = doc.errors[0]?.linePos?.[0]?.line;
        hits.push(unparseableHit(path, errLine, "YAML"));
      }
      continue;
    }
    if (doc.contents === null) continue;
    const profile = yamlDocumentProfile(doc.contents);
    if (profile !== undefined && isDevOnlySpringProfile(profile)) continue;

    const visit = (node: unknown, prefix: string) => {
      if (isMap(node)) {
        for (const item of node.items) {
          if (!isPair(item) || !isScalar(item.key)) continue;
          const keyStr = String(item.key.value ?? "").trim();
          if (keyStr === "") continue;
          const fullKey = prefix === "" ? keyStr : `${prefix}.${keyStr}`;
          if (isScalar(item.value)) {
            const strVal = scalarToCheckableString(item.value.value);
            if (strVal === undefined) continue;
            const offset = item.key.range?.[0];
            const line = offset === undefined ? undefined : lineCounter.linePos(offset).line;
            if (isSecretKeyName(fullKey) && hasHardcodedSecretLiteral(strVal)) {
              hits.push(secretHit(path, line, fullKey));
            } else if (
              /(?:^|\.)(?:url|uri|connection-?string)$/i.test(fullKey) &&
              connectionStringHasSecret(strVal)
            ) {
              hits.push(secretHit(path, line, fullKey));
            }
          } else {
            visit(item.value, fullKey);
          }
        }
      } else if (isSeq(node)) {
        for (const child of node.items) visit(child, prefix);
      }
    };
    visit(doc.contents, "");
  }
  return hits;
}

/**
 * Strips JSONC `//` and `/* ... *\/` comments AND trailing commas before `}` or `]` while
 * preserving string literals and line count (ASP.NET Core's JSON configuration loader allows both).
 */
function stripJsonc(text: string): string {
  // Pass 1: strip comments while preserving strings and newlines.
  let noComments = "";
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (inString) {
      noComments += ch;
      if (ch === "\\" && next !== undefined) {
        noComments += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") noComments += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    noComments += ch;
    i++;
  }

  // Pass 2: drop trailing commas immediately preceding `}` or `]` outside strings.
  let out = "";
  inString = false;
  for (let j = 0; j < noComments.length; j++) {
    const ch = noComments[j] as string;
    const next = noComments[j + 1];
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        j++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k] as string)) k++;
      if (noComments[k] === "}" || noComments[k] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** Finds the 1-based line number of JSON key `"<leaf>"` in `raw`. */
function findJsonKeyLine(raw: string, leaf: string): number | undefined {
  const escaped = leaf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`"${escaped}"\\s*:`).exec(raw);
  if (match === null) return undefined;
  return lineLocator(raw)(match.index);
}

function checkDotnetAppSettingsFile(path: string, content: string): Hit[] {
  if (isTestFile(path) || isDotnetDevOrTestSettings(path)) return [];
  const raw = content.replace(/^\uFEFF/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    return [unparseableHit(path, undefined, "JSON")];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const hits: Hit[] = [];

  const visit = (obj: Record<string, unknown>, prefix: string) => {
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix === "" ? key : `${prefix}.${key}`;
      const strVal = scalarToCheckableString(value);
      if (strVal !== undefined) {
        if (
          prefix === "" &&
          DOTNET_ENV_NAMES.has(key.toUpperCase()) &&
          strVal.trim().toLowerCase() === "development"
        ) {
          const envName = key.toUpperCase();
          hits.push({
            rule: "dotnet-development-env",
            severity: "high",
            category: "config",
            title: `${envName}=Development is set in ${path}`,
            description: `${path} sets ${envName} to "Development", enabling developer exception pages and diagnostics in production.`,
            remediation: `Remove ${envName}="Development" from ${path} (keep Development settings in appsettings.Development.json only).`,
            file: path,
            line: findJsonKeyLine(raw, key),
            match: `appsettings-${envName}-Development`,
          });
        } else if (prefix.toLowerCase() === "connectionstrings" || /connectionstring/i.test(key)) {
          if (connectionStringHasSecret(strVal)) {
            hits.push(secretHit(path, findJsonKeyLine(raw, key), fullKey));
          }
        } else if (isSecretKeyName(fullKey) && hasHardcodedSecretLiteral(strVal)) {
          hits.push(secretHit(path, findJsonKeyLine(raw, key), fullKey));
        }
      } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        visit(value as Record<string, unknown>, fullKey);
      }
    }
  };

  visit(parsed as Record<string, unknown>, "");
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Public entry point

/**
 * Runs static compiled & JVM/CLR runtime SecOps checks across Dockerfiles, start scripts,
 * JVM configs, .NET configs, and runtime environment variables.
 */
export function checkCompiledRuntimeConfig(input: CompiledRuntimeConfigInput): Finding[] {
  const hits: Hit[] = [];

  for (const file of input.files) {
    if (file.kind === "dockerfile" || isDockerfile(file.path)) {
      hits.push(...checkDockerfile(file.path, file.content, input.language, input.appPort));
    } else if (isScript(file.path)) {
      hits.push(...checkShellScript(file.path, file.content));
    } else if (isProcfile(file.path)) {
      hits.push(...checkProcfile(file.path, file.content));
    } else if (isJavaProperties(file.path)) {
      hits.push(...checkJavaPropertiesFile(file.path, file.content));
    } else if (isJavaYaml(file.path)) {
      hits.push(...checkJavaYamlFile(file.path, file.content));
    } else if (isDotnetAppSettings(file.path)) {
      hits.push(...checkDotnetAppSettingsFile(file.path, file.content));
    }
  }

  if (input.env !== undefined) {
    const jmxPorts = new Map<string, "high" | "medium">();
    for (const [name, raw] of Object.entries(input.env)) {
      const value = unquote(raw);
      if (DOTNET_ENV_NAMES.has(name) && value.toLowerCase() === "development") {
        hits.push({
          rule: "dotnet-development-env",
          severity: "high",
          category: "config",
          title: `${name}=Development is set in the container environment`,
          description: `The runtime environment sets ${name}=Development, enabling developer exception pages and diagnostics in production.`,
          remediation: `Set ${name}=Production in production.`,
          match: `env-${name}-Development`,
        });
      }
      checkJvmFlagsText(value, {}, `ENV ${name}`, hits, jmxPorts);
    }
  }

  return sortFindings(hits.map(toFinding));
}
