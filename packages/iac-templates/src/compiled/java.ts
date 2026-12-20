/**
 * Feature 088 (T8804): Hardened multi-stage Dockerfile renderer for Java and Kotlin applications.
 *
 * - Standard JVM: Maven/Gradle (or wrapper on Eclipse Temurin JDK) build stage -> digest-pinned
 *   zero-shell `gcr.io/distroless/java21-debian12:nonroot` (or Java 17 / Java 25), uid 65532,
 *   container-aware JVM memory flags (`-XX:MaxRAMPercentage=75.0 -XX:InitialRAMPercentage=50.0
 *   -XX:+ExitOnOutOfMemoryError`, without obsolete `-XX:+UseContainerSupport` or
 *   `-Djava.security.egd`), exec-form `ENTRYPOINT` so the JVM runs directly as PID 1 and handles
 *   `SIGTERM` graceful shutdown.
 * - Optional GraalVM Native Image (`javaNativeImage: true`): GraalVM Community builder ->
 *   digest-pinned `gcr.io/distroless/base-debian12:nonroot`, exec-form `ENTRYPOINT ["/app/app"]`.
 * - Spring Boot HTTP vs non-HTTP: when `framework === "spring-boot"` and `springServer === undefined`
 *   (bare non-HTTP starter), omits `EXPOSE` and HTTP/shutdown/forwarded-header env vars.
 */
import { OpsCrewError } from "@opscrew/core";
import { JVM_MAX_RAM_PERCENTAGE_RANGE, type ProjectFacts } from "@opscrew/plan-schema";
import { type ResolveImageDigest, tagOnlyNote } from "../docker/images";
import {
  appDirectory,
  copy,
  envLine,
  type KeptFolders,
  runAs,
  supercronic,
} from "../docker/stacks";
import { IMAGES, type PinArch } from "../pins";
import { javaBuilderImage, javaMajor, javaRuntimeImage } from "./images";
import { DISTROLESS_NONROOT_USER } from "./server";

/** Java/Kotlin build tools recognized by the hardened renderer. */
export type JavaBuildTool = "maven" | "gradle" | "gradle-kts";

/** Java/Kotlin frameworks recognized by the hardened renderer. */
export type JavaFramework = "spring-boot" | "quarkus" | "micronaut" | "ktor";

/** Spring Boot's embedded HTTP server. */
export type SpringEmbeddedServer = "tomcat" | "undertow" | "jetty" | "netty";

/**
 * What detection found in a Java/Kotlin repository (`detectJavaRuntime` shape, copied since
 * `@opscrew/iac-templates` does not depend on `@opscrew/detect`).
 */
export interface JavaBuiltApp {
  buildTool?: JavaBuildTool | undefined;
  wrapper?: boolean | undefined;
  kotlin?: boolean | undefined;
  framework?: JavaFramework | undefined;
  /** Embedded HTTP server when `framework === "spring-boot"`; undefined means non-HTTP starter. */
  springServer?: SpringEmbeddedServer | undefined;
  migrations?: readonly ("flyway" | "liquibase")[] | undefined;
  nativeImage?: boolean | undefined;
  javaVersion?: string | undefined;
  manifestFile?: string | undefined;
}

/** The `app.build` fields {@link javaDockerfile} reads. */
export interface JavaImageBuild {
  jvmMaxRamPercentage?: number | undefined;
  javaNativeImage?: boolean | undefined;
  runtime?: { language: string; version?: string | undefined } | undefined;
}

/** Options for {@link javaDockerfile}. */
export interface JavaImageOptions {
  build?: JavaImageBuild | undefined;
  app?: JavaBuiltApp | undefined;
  /** Port the HTTP server listens on inside the container (default 8080). */
  port?: number | undefined;
  /** Graceful drain timeout in seconds, aligned to `deploy.drainSeconds` (default 30). */
  drainSeconds?: number | undefined;
  /** The app's plan path, referenced in Dockerfile comments. */
  planFile: string;
  /** Architecture for supercronic when the plan has cron jobs. */
  cron?: PinArch | undefined;
  kept?: KeptFolders | undefined;
  resolveImageDigest?: ResolveImageDigest | undefined;
}

const DEFAULT_JVM_MAX_RAM_PERCENTAGE = 75;
const DEFAULT_JVM_INITIAL_RAM_PERCENTAGE = 50;
const DEFAULT_JAVA_PORT = 8080;
const DEFAULT_DRAIN_SECONDS = 30;

function formatRamPercent(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

/**
 * True when the Java/Kotlin app serves HTTP traffic.
 * Worker apps (`facts.appKind === "worker"`) and bare Spring Boot starters
 * (`framework === "spring-boot"` with `springServer === undefined`) are treated as non-HTTP.
 */
export function isHttpJavaApp(facts: ProjectFacts, app?: JavaBuiltApp): boolean {
  if (facts.appKind === "worker") return false;
  if (app?.framework === "spring-boot") return app.springServer !== undefined;
  return true;
}

function validateJvmMaxRam(value: number): number {
  const { min, max } = JVM_MAX_RAM_PERCENTAGE_RANGE;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `jvmMaxRamPercentage must be between ${min} and ${max} (got ${value}).`,
      { hint: "Set app.build.jvmMaxRamPercentage to a number from 10 to 95 (75 is the default)." },
    );
  }
  return value;
}

/**
 * Shell snippet that selects the single runnable JAR in `dirGlob` and copies it to `/out/app.jar`:
 * prefers `*-runner.jar` / `*-all.jar` / `*-jar-with-dependencies.jar`, excludes non-runnable
 * artifacts (`original-*.jar`, `*-plain.jar`, `*.original`, `*-sources.jar`, `*-javadoc.jar`,
 * `*-tests.jar`), sorts deterministically, and fails loudly if 0 or >1 runnable candidates remain.
 */
export function jarDiscoveryCommand(dirGlob: string): string {
  const excludes =
    "! -name 'original-*.jar' ! -name '*-plain.jar' ! -name '*.original' ! -name '*-sources.jar' ! -name '*-javadoc.jar' ! -name '*-tests.jar'";
  return [
    "mkdir -p /out",
    `preferred=$(find ${dirGlob} -maxdepth 1 -type f \\( -name '*-runner.jar' -o -name '*-all.jar' -o -name '*-jar-with-dependencies.jar' \\) ${excludes} | LC_ALL=C sort)`,
    `if [ -n "$preferred" ]; then candidates="$preferred"; else candidates=$(find ${dirGlob} -maxdepth 1 -type f -name '*.jar' ${excludes} | LC_ALL=C sort); fi`,
    "count=$(printf '%s\\n' \"$candidates\" | grep -c . || true)",
    `if [ "$count" -ne 1 ]; then echo "Expected exactly 1 runnable JAR in ${dirGlob}, found $count:" >&2; printf '%s\\n' "$candidates" >&2; exit 1; fi`,
    'cp "$candidates" /out/app.jar',
  ].join(" && ");
}

function gradleBuildTask(framework: JavaFramework | undefined): string {
  switch (framework) {
    case "spring-boot":
      return "bootJar -x test";
    case "quarkus":
      return "build -x test -Dquarkus.package.jar.type=uber-jar";
    case "ktor":
      return "buildFatJar -x test";
    case "micronaut":
      return "shadowJar -x test";
    default:
      return "assemble -x test";
  }
}

function gradleNativeCommand(gradleCmd: string, framework: JavaFramework | undefined): string {
  if (framework === "quarkus") {
    return `${gradleCmd} --no-daemon build -x test -Dquarkus.native.enabled=true`;
  }
  return `${gradleCmd} --no-daemon nativeCompile -x test`;
}

function mavenNativeCommand(mvnCmd: string, framework: JavaFramework | undefined): string {
  switch (framework) {
    case "quarkus":
      return `${mvnCmd} -B -DskipTests -Dnative package`;
    case "micronaut":
      return `${mvnCmd} -B -DskipTests -Dpackaging=native-image package`;
    default:
      return `${mvnCmd} -B -DskipTests -Pnative native:compile`;
  }
}

/**
 * Shell snippet that selects the single compiled GraalVM native binary and copies it to `/out/app`:
 * searches `build` for `*-runner` on Quarkus Gradle, `target` for `*-runner` on Quarkus Maven,
 * `build/native/nativeCompile` on other Gradle builds, and `target` on other Maven builds; sorts
 * deterministically and fails loudly if 0 or >1 executable candidates remain.
 */
export function nativeBinaryDiscoveryCommand(
  buildTool: JavaBuildTool,
  framework?: JavaFramework,
): string {
  const isMaven = buildTool === "maven";
  const searchDir = isMaven
    ? "target"
    : framework === "quarkus"
      ? "build"
      : "build/native/nativeCompile";
  const nameFilter =
    framework === "quarkus" ? "-name '*-runner'" : "! -name '*.jar' ! -name '*.so'";
  return [
    "mkdir -p /out",
    `candidates=$(find ${searchDir} -maxdepth 1 -type f -executable ${nameFilter} | LC_ALL=C sort)`,
    "count=$(printf '%s\\n' \"$candidates\" | grep -c . || true)",
    `if [ "$count" -ne 1 ]; then echo "Expected exactly 1 native binary in ${searchDir}, found $count:" >&2; printf '%s\\n' "$candidates" >&2; exit 1; fi`,
    'cp "$candidates" /out/app && chmod 755 /out/app',
  ].join(" && ");
}

function javaHttpEnv(
  app: JavaBuiltApp | undefined,
  port: number,
  drainSeconds: number,
): Record<string, string> {
  switch (app?.framework) {
    case "spring-boot":
      return {
        SERVER_PORT: String(port),
        SERVER_SHUTDOWN: "graceful",
        SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE: `${drainSeconds}s`,
        SERVER_FORWARD_HEADERS_STRATEGY: "framework",
      };
    case "quarkus":
      return {
        QUARKUS_HTTP_PORT: String(port),
        QUARKUS_HTTP_HOST: "0.0.0.0",
        QUARKUS_HTTP_PROXY_PROXY_ADDRESS_FORWARDING: "true",
        QUARKUS_SHUTDOWN_TIMEOUT: `${drainSeconds}S`,
      };
    case "micronaut":
      return {
        MICRONAUT_SERVER_PORT: String(port),
        MICRONAUT_SERVER_HOST: "0.0.0.0",
      };
    default:
      return { PORT: String(port) };
  }
}

/**
 * Renders a hardened multi-stage Dockerfile for a Java or Kotlin application.
 */
export function javaDockerfile(facts: ProjectFacts, options: JavaImageOptions): string {
  const app = options.app;
  const build = options.build;
  const dir = appDirectory(facts);
  const from = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const buildTool: JavaBuildTool = app?.buildTool ?? "maven";
  const isGradle = buildTool === "gradle" || buildTool === "gradle-kts";
  const wrapper = app?.wrapper ?? false;
  const nativeImage = build?.javaNativeImage === true;
  const major = javaMajor(facts, build, app?.javaVersion);
  const port = options.port ?? facts.port ?? DEFAULT_JAVA_PORT;
  const drainSeconds = options.drainSeconds ?? DEFAULT_DRAIN_SECONDS;
  const isHttp = isHttpJavaApp(facts, app);
  const kept = options.kept ?? {};

  const maxRam = validateJvmMaxRam(build?.jvmMaxRamPercentage ?? DEFAULT_JVM_MAX_RAM_PERCENTAGE);
  const initialRam = Math.min(DEFAULT_JVM_INITIAL_RAM_PERCENTAGE, maxRam);

  const builder = javaBuilderImage(major, { buildTool, wrapper, nativeImage });
  const runtime = javaRuntimeImage(major, nativeImage);
  const toolDonor =
    nativeImage && !wrapper
      ? javaBuilderImage(major, { buildTool, wrapper: false, nativeImage: false })
      : undefined;

  const tagNotes = [
    ...tagOnlyNote(builder, "builder FROM line"),
    ...(toolDonor === undefined ? [] : tagOnlyNote(toolDonor, "tool COPY line")),
    ...tagOnlyNote(runtime, "runtime FROM line"),
  ];

  const buildLines: string[] = [`FROM ${builder.ref} AS build`, "WORKDIR /src"];

  if (nativeImage && toolDonor !== undefined) {
    if (isGradle) {
      buildLines.push(
        "# Copy Gradle from the pinned Gradle image so GraalVM builds without a wrapper.",
        `COPY --from=${toolDonor.ref} /opt/gradle /opt/gradle`,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Dockerfile ENV expansion.
        'ENV PATH="/opt/gradle/bin:${PATH}"',
      );
    } else {
      buildLines.push(
        "# Copy Maven from the pinned Maven image so GraalVM builds without a wrapper.",
        `COPY --from=${toolDonor.ref} /usr/share/maven /usr/share/maven`,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Dockerfile ENV expansion.
        'ENV PATH="/usr/share/maven/bin:${PATH}"',
      );
    }
  }

  if (isGradle) {
    buildLines.push(copy("COPY", [dir], "."));
    const gradleCmd = wrapper ? "./gradlew" : "gradle";
    if (wrapper) buildLines.push("RUN chmod +x ./gradlew");
    if (nativeImage) {
      buildLines.push(
        `RUN ${gradleNativeCommand(gradleCmd, app?.framework)} && ${nativeBinaryDiscoveryCommand(buildTool, app?.framework)}`,
      );
    } else {
      const task = gradleBuildTask(app?.framework);
      buildLines.push(
        `RUN ${gradleCmd} --no-daemon ${task} && ${jarDiscoveryCommand("build/libs")}`,
      );
    }
  } else {
    const mvnCmd = wrapper ? "./mvnw" : "mvn";
    if (wrapper) {
      buildLines.push(copy("COPY", [from(".mvn")], ".mvn"));
      buildLines.push(copy("COPY", [from("mvnw"), from("pom.xml")], "./"));
      buildLines.push("RUN chmod +x ./mvnw && ./mvnw -B dependency:go-offline || true");
    } else {
      buildLines.push(copy("COPY", [from("pom.xml")], "./"));
      buildLines.push("RUN mvn -B dependency:go-offline || true");
    }
    buildLines.push(copy("COPY", [dir], "."));
    if (nativeImage) {
      buildLines.push(
        `RUN ${mavenNativeCommand(mvnCmd, app?.framework)} && ${nativeBinaryDiscoveryCommand(buildTool, app?.framework)}`,
      );
    } else {
      const quarkusFlag =
        app?.framework === "quarkus" ? " -Dquarkus.package.jar.type=uber-jar" : "";
      buildLines.push(
        `RUN ${mvnCmd} -B -DskipTests${quarkusFlag} package && ${jarDiscoveryCommand("target")}`,
      );
    }
  }

  const runtimeEnv: Record<string, string> = {
    ...(isHttp ? javaHttpEnv(app, port, drainSeconds) : {}),
  };

  const runtimeLines: string[] = [
    `FROM ${runtime.ref} AS runtime`,
    "WORKDIR /app",
    ...supercronic(options.cron, options.planFile),
  ];

  if (!nativeImage) {
    runtimeLines.push(
      "# Container-aware JVM heap bounds derived from container cgroup memory limits (JDK 17+).",
      `ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=${formatRamPercent(maxRam)} -XX:InitialRAMPercentage=${formatRamPercent(initialRam)} -XX:+ExitOnOutOfMemoryError"`,
    );
  }

  if (Object.keys(runtimeEnv).length > 0) {
    if (app?.framework === "spring-boot") {
      runtimeLines.push(
        "# Graceful SIGTERM shutdown and trusted proxy headers behind Caddy -> kamal-proxy --forward-headers.",
      );
    }
    runtimeLines.push(envLine(runtimeEnv));
  }

  if (nativeImage) {
    runtimeLines.push(`COPY --from=build --chown=${DISTROLESS_NONROOT_USER} /out/app /app/app`);
  } else {
    runtimeLines.push(
      `COPY --from=build --chown=${DISTROLESS_NONROOT_USER} /out/app.jar /app/app.jar`,
    );
  }

  runtimeLines.push(...runAs(DISTROLESS_NONROOT_USER, kept, options.planFile));
  if (isHttp) runtimeLines.push(`EXPOSE ${port}`);
  runtimeLines.push(
    "# Exec-form ENTRYPOINT runs directly as PID 1 so SIGTERM triggers graceful drain (zero shell).",
    nativeImage
      ? 'ENTRYPOINT ["/app/app"]'
      : 'ENTRYPOINT ["/usr/bin/java", "-jar", "/app/app.jar"]',
  );

  const label = app?.kotlin ? "kotlin" : "java";
  return [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew (${label}${nativeImage ? "-native" : "-jvm"}). You own this file: edit it freely; OpsCrew only creates it`,
    "# when it is missing.",
    ...tagNotes,
    ...(dir === "."
      ? []
      : [`# Built from the repository root; only ${dir} is copied into the build stage.`]),
    "",
    ...buildLines,
    "",
    ...runtimeLines,
    "",
  ].join("\n");
}
