/**
 * Feature 088 compiled and JVM/CLR runtime signals: Java/Kotlin (Maven/Gradle, Spring Boot
 * embedded server, Quarkus, Micronaut, Ktor, Flyway/Liquibase, GraalVM native image), Go
 * (`go.mod`, main packages, CGO needs, migrations), Rust (`Cargo.toml`, Axum/Actix-web/Rocket/Poem,
 * SQLx/Diesel/SeaORM, binaries), and .NET (`*.csproj`, ASP.NET Core/Kestrel, `PublishAot`, EF Core).
 */
import { join } from "node:path";
import { isRecord, readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { listProjectFiles } from "./files";
import { parseTomlSafe, parseYamlSafe, readUnits } from "./manifests";
import {
  basenameRel,
  depthOf,
  dirnameRel,
  isWithin,
  joinRel,
  relativeTo,
  sortStrings,
} from "./paths";
import { firstLine } from "./runtime-versions";
import { MAX_SOURCE_FILES, stripComments } from "./trusted-proxy";

/** Java/Kotlin build tools OpsCrew recognizes. */
export type JavaBuildTool = "maven" | "gradle" | "gradle-kts";

/** Java/Kotlin server frameworks OpsCrew recognizes (feature 088). */
export type JavaFramework = "spring-boot" | "quarkus" | "micronaut" | "ktor";

/** Spring Boot's embedded HTTP server. */
export type SpringEmbeddedServer = "tomcat" | "undertow" | "jetty" | "netty";

/** Java/Kotlin database migration tools. */
export type JavaMigrationTool = "flyway" | "liquibase";

/** Signals describing a Java or Kotlin application (feature 088). */
export interface JavaRuntimeSignals {
  buildTool?: JavaBuildTool;
  /** True when `mvnw` (Maven) or `gradlew` (Gradle) is present next to the manifest. */
  wrapper: boolean;
  /** True when Kotlin source files or Kotlin compiler plugins/dependencies are present. */
  kotlin: boolean;
  framework?: JavaFramework;
  /** Embedded server when `framework === "spring-boot"`. */
  springServer?: SpringEmbeddedServer;
  /** Detected database migration tools (`flyway`, `liquibase`), sorted. */
  migrations: JavaMigrationTool[];
  /** True when GraalVM Native Image build plugin or Quarkus native config is detected. */
  nativeImage: boolean;
  /** Declared Java version from `pom.xml` or `build.gradle(.kts)`. */
  javaVersion?: string;
  /** Repo-relative path to the detected build manifest. */
  manifestFile?: string;
}

/** Go database migration tools. */
export type GoMigrationTool = "goose" | "golang-migrate" | "gorm-automigrate";

/** Signals describing a Go application (feature 088). */
export interface GoRuntimeSignals {
  hasGoMod: boolean;
  modulePath?: string;
  goVersion?: string;
  /** App-relative directories containing `package main` (non-test `.go` files), sorted. */
  mainPackages: string[];
  /** True when `import "C"`, `#cgo` directives, or known CGO-dependent modules are found. */
  cgoNeeded: boolean;
  /** Deterministic evidence explaining why CGO is needed, sorted. */
  cgoEvidence: string[];
  migrations: GoMigrationTool[];
}

/** Rust web frameworks OpsCrew recognizes (feature 088). */
export type RustFramework = "axum" | "actix-web" | "rocket" | "poem";

/** Rust database migration tools. */
export type RustMigrationTool = "sqlx" | "diesel" | "sea-orm";

/** Signals describing a Rust application (feature 088). */
export interface RustRuntimeSignals {
  hasCargoToml: boolean;
  packageName?: string;
  /** Compiled binary target names (`[[bin]]` or `[package].name` with `src/main.rs`), sorted. */
  binaryNames: string[];
  workspace: boolean;
  frameworks: RustFramework[];
  migrations: RustMigrationTool[];
  rustVersion?: string;
}

/** Signals describing a .NET application (feature 088). */
export interface DotnetRuntimeSignals {
  /** Repo-relative paths of non-test `*.csproj` files in scope, sorted. */
  projects: string[];
  /** Primary web project (`Microsoft.NET.Sdk.Web`), else shallowest non-test `.csproj`. */
  webProject?: string;
  /** `<AssemblyName>` if declared, else the project filename without `.csproj`. */
  assemblyName?: string;
  /** True when ASP.NET Core / Kestrel is used (`Microsoft.NET.Sdk.Web`, `AspNetCore`, `UseKestrel`). */
  kestrel: boolean;
  /** Declared .NET target framework version (e.g. `"8.0"`, `"9.0"`). */
  targetFramework?: string;
  /** True when `<PublishAot>true</PublishAot>` is set in the project or `Directory.Build.props`. */
  publishAot: boolean;
  /** True when Entity Framework Core package or model snapshot is detected. */
  efCore: boolean;
}

/** Aggregated compiled & JVM/CLR runtime signals for an app directory (feature 088). */
export interface CompiledRuntimeSignals {
  java: JavaRuntimeSignals;
  go: GoRuntimeSignals;
  rust: RustRuntimeSignals;
  dotnet: DotnetRuntimeSignals;
}

/** Go modules that require CGO (`CGO_ENABLED=1`) to compile. */
const CGO_GO_MODULES: readonly string[] = [
  "github.com/mattn/go-sqlite3",
  "gorm.io/driver/sqlite",
  "github.com/confluentinc/confluent-kafka-go",
  "github.com/godror/godror",
  "github.com/h2non/bimg",
  "gopkg.in/gographics/imagick",
  "github.com/chai2010/webp",
  "github.com/tecbot/gorocksdb",
];

const RUST_FRAMEWORKS: readonly RustFramework[] = ["actix-web", "axum", "poem", "rocket"];

const byDepth = (a: string, b: string) => depthOf(a) - depthOf(b) || (a < b ? -1 : 1);

function makeReader(root: string) {
  return (file: string) => readTextIfExists(join(root, ...file.split("/")));
}

function capture(text: string | undefined, pattern: RegExp): string | undefined {
  return pattern.exec(text ?? "")?.[1]?.trim() || undefined;
}

function normalizeJavaVersion(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.replace(/^1[_.](\d+)$/, "$1");
}

/** Parses all required module paths from `go.mod`, including `// indirect` requirements. */
function allGoModModules(goModText: string): Set<string> {
  const modules = new Set<string>();
  let inBlock = false;
  for (const raw of goModText.split(/\r?\n/)) {
    const line = raw.trim();
    if (inBlock && line === ")") {
      inBlock = false;
      continue;
    }
    if (/^require\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    const spec = inBlock ? line : /^require\s+(.+)$/.exec(line)?.[1];
    if (!spec || spec.startsWith("//")) continue;
    const match = /^(\S+)\s+v\S+/.exec(spec);
    if (match?.[1]) modules.add(match[1].replace(/(?:\/|\.)v\d+$/, ""));
  }
  return modules;
}

/** True when a Quarkus application.properties/yml/yaml enables native image builds. */
function hasQuarkusNativeConfig(file: string, content: string): boolean {
  if (file.endsWith(".properties")) {
    return (
      /^[ \t]*quarkus\.native\.enabled[ \t]*[=:][ \t]*true(?:\s|$)/im.test(content) ||
      /^[ \t]*quarkus\.package\.type[ \t]*[=:][ \t]*native(?:\s|$)/im.test(content)
    );
  }
  const parsed = parseYamlSafe(content);
  if (!isRecord(parsed)) return false;
  if (parsed["quarkus.native.enabled"] === true || parsed["quarkus.package.type"] === "native") {
    return true;
  }
  const quarkus = parsed.quarkus;
  if (!isRecord(quarkus)) return false;
  if (isRecord(quarkus.native) && quarkus.native.enabled === true) return true;
  if (isRecord(quarkus.package) && quarkus.package.type === "native") return true;
  return false;
}

/** Detects Java/Kotlin build tool, framework, embedded server, migrations, and native-image hints. */
export async function detectJavaRuntime(root: string, appDir = "."): Promise<JavaRuntimeSignals> {
  const { files } = await listProjectFiles(root);
  return detectJavaRuntimeWithFiles(root, normalizeAppDir(appDir), files);
}

async function detectJavaRuntimeWithFiles(
  root: string,
  dir: string,
  files: readonly string[],
): Promise<JavaRuntimeSignals> {
  const fileSet = new Set(files);
  const read = makeReader(root);

  const signals: JavaRuntimeSignals = {
    wrapper: false,
    kotlin: false,
    migrations: [],
    nativeImage: false,
  };

  const folders = dir === "." ? ["."] : [dir, "."];
  let manifestFile: string | undefined;
  let buildTool: JavaBuildTool | undefined;
  let manifestDir: string | undefined;

  for (const folder of folders) {
    const candidates: [string, JavaBuildTool][] = [
      ["pom.xml", "maven"],
      ["build.gradle.kts", "gradle-kts"],
      ["build.gradle", "gradle"],
    ];
    for (const [name, tool] of candidates) {
      const path = joinRel(folder, name);
      if (fileSet.has(path)) {
        manifestFile = path;
        buildTool = tool;
        manifestDir = folder;
        break;
      }
    }
    if (manifestFile !== undefined) break;
  }

  if (manifestFile === undefined || buildTool === undefined || manifestDir === undefined) {
    return signals;
  }

  signals.buildTool = buildTool;
  signals.manifestFile = manifestFile;
  signals.wrapper =
    buildTool === "maven"
      ? fileSet.has(joinRel(manifestDir, "mvnw"))
      : fileSet.has(joinRel(manifestDir, "gradlew"));

  const text = (await read(manifestFile)) ?? "";
  const stripped =
    buildTool === "maven" ? text.replace(/<!--[\s\S]*?-->/g, "") : stripComments(text, "js");

  const [unit] = await readUnits([manifestFile], read);
  const runtimeDeps = (unit?.dependencies ?? []).filter(
    (dep) => dep.ecosystem === "maven" && !dep.dev,
  );
  const depNames = new Set(runtimeDeps.map((dep) => dep.name));
  const hasDepPrefix = (prefix: string) => runtimeDeps.some((dep) => dep.name.startsWith(prefix));

  // Kotlin detection: `.kt` files or Kotlin plugin/dependency.
  signals.kotlin =
    files.some((f) => isWithin(dir, f) && f.endsWith(".kt")) ||
    /\bkotlin\s*\(\s*["']jvm["']\s*\)|org\.jetbrains\.kotlin|kotlin-stdlib/.test(stripped);

  // Java version.
  const rawJavaVersion =
    buildTool === "maven"
      ? (capture(stripped, /<maven\.compiler\.release>\s*(\d[^<]*)</) ??
        capture(stripped, /<java\.version>\s*(\d[^<]*)</) ??
        capture(stripped, /<maven\.compiler\.source>\s*(\d[^<]*)</))
      : (capture(stripped, /JavaLanguageVersion\.of\(\s*["']?(\d+(?:[_.]\d+)?)/) ??
        capture(stripped, /\bjvmToolchain\s*\(\s*["']?(\d+(?:[_.]\d+)?)/) ??
        capture(
          stripped,
          /\bsourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?["']?(\d+(?:[_.]\d+)?)/,
        ));
  const javaVersion = normalizeJavaVersion(rawJavaVersion);
  if (javaVersion !== undefined) signals.javaVersion = javaVersion;

  // Framework detection.
  const isSpring =
    hasDepPrefix("org.springframework.boot:") ||
    /\bspring-boot-starter(?:-web|-webflux)?\b|org\.springframework\.boot/.test(stripped);
  const isQuarkus = hasDepPrefix("io.quarkus:") || /\bio\.quarkus\b/.test(stripped);
  const isMicronaut = hasDepPrefix("io.micronaut:") || /\bio\.micronaut\b/.test(stripped);
  const isKtor = hasDepPrefix("io.ktor:ktor-server-") || /\bio\.ktor:ktor-server-/.test(stripped);

  if (isSpring) {
    signals.framework = "spring-boot";
    const hasUndertow =
      depNames.has("org.springframework.boot:spring-boot-starter-undertow") ||
      /\bspring-boot-starter-undertow\b/.test(stripped);
    const hasJetty =
      depNames.has("org.springframework.boot:spring-boot-starter-jetty") ||
      /\bspring-boot-starter-jetty\b/.test(stripped);
    const hasWebflux =
      depNames.has("org.springframework.boot:spring-boot-starter-webflux") ||
      /\bspring-boot-starter-webflux\b/.test(stripped);
    const hasWeb =
      depNames.has("org.springframework.boot:spring-boot-starter-web") ||
      /\bspring-boot-starter-web\b/.test(stripped);
    const hasTomcat =
      depNames.has("org.springframework.boot:spring-boot-starter-tomcat") ||
      /\bspring-boot-starter-tomcat\b/.test(stripped);

    if (hasUndertow) signals.springServer = "undertow";
    else if (hasJetty) signals.springServer = "jetty";
    else if (hasWebflux && !hasWeb) signals.springServer = "netty";
    else if (hasWeb || hasTomcat) signals.springServer = "tomcat";
  } else if (isQuarkus) {
    signals.framework = "quarkus";
  } else if (isMicronaut) {
    signals.framework = "micronaut";
  } else if (isKtor) {
    signals.framework = "ktor";
  }

  // Migrations: Flyway and Liquibase (runtime dependencies or migration files only, never test-scoped).
  const resourceDirs = [...new Set([dir, manifestDir])];
  const migrations = new Set<JavaMigrationTool>();
  if (
    hasDepPrefix("org.flywaydb:") ||
    depNames.has("io.quarkus:quarkus-flyway") ||
    runtimeDeps.some((dep) => /flyway/i.test(dep.name)) ||
    resourceDirs.some((resDir) =>
      files.some(
        (f) =>
          isWithin(resDir, f) &&
          /^src\/main\/resources\/db\/migration\/.+\.sql$/i.test(relativeTo(resDir, f)),
      ),
    )
  ) {
    migrations.add("flyway");
  }
  if (
    hasDepPrefix("org.liquibase:") ||
    depNames.has("io.quarkus:quarkus-liquibase") ||
    runtimeDeps.some((dep) => /liquibase/i.test(dep.name)) ||
    resourceDirs.some((resDir) =>
      files.some(
        (f) =>
          isWithin(resDir, f) &&
          /^src\/main\/resources\/db\/changelog\//.test(relativeTo(resDir, f)),
      ),
    )
  ) {
    migrations.add("liquibase");
  }
  signals.migrations = sortStrings(migrations) as JavaMigrationTool[];

  // GraalVM Native Image hints.
  let nativeImage = /org\.graalvm\.buildtools|native-maven-plugin|nativeCompile/.test(stripped);
  if (!nativeImage) {
    for (const resDir of resourceDirs) {
      for (const props of [
        "src/main/resources/application.properties",
        "src/main/resources/application.yml",
        "src/main/resources/application.yaml",
      ]) {
        const content = await read(joinRel(resDir, props));
        if (content !== undefined && hasQuarkusNativeConfig(props, content)) {
          nativeImage = true;
          break;
        }
      }
      if (nativeImage) break;
    }
  }
  signals.nativeImage = nativeImage;

  return signals;
}

/** Detects Go module metadata, `package main` directories, CGO requirements, and migrations. */
export async function detectGoRuntime(root: string, appDir = "."): Promise<GoRuntimeSignals> {
  const { files } = await listProjectFiles(root);
  return detectGoRuntimeWithFiles(root, normalizeAppDir(appDir), files);
}

async function detectGoRuntimeWithFiles(
  root: string,
  dir: string,
  files: readonly string[],
): Promise<GoRuntimeSignals> {
  const fileSet = new Set(files);
  const read = makeReader(root);

  const signals: GoRuntimeSignals = {
    hasGoMod: false,
    mainPackages: [],
    cgoNeeded: false,
    cgoEvidence: [],
    migrations: [],
  };

  const folders = dir === "." ? ["."] : [dir, "."];
  const goModPath = folders.map((f) => joinRel(f, "go.mod")).find((p) => fileSet.has(p));
  if (goModPath === undefined) return signals;

  signals.hasGoMod = true;
  const goModText = (await read(goModPath)) ?? "";
  const modulePath = capture(goModText, /^module\s+(\S+)/m);
  if (modulePath !== undefined) signals.modulePath = modulePath;
  const goVersion =
    capture(goModText, /^toolchain\s+go(\S+)/m) ?? capture(goModText, /^go\s+(\S+)/m);
  if (goVersion !== undefined) signals.goVersion = goVersion;

  // Include indirect requires too: transitive CGO modules still require CGO_ENABLED=1 at build time.
  const goDeps = allGoModModules(goModText);

  const cgoEvidence = new Set<string>();
  for (const mod of CGO_GO_MODULES) {
    if (goDeps.has(mod)) cgoEvidence.add(`go.mod: ${mod}`);
  }

  const mainDirs = new Set<string>();
  const migrations = new Set<GoMigrationTool>();
  const goFiles = files
    .filter(
      (f) =>
        isWithin(dir, f) &&
        f.endsWith(".go") &&
        !f.endsWith("_test.go") &&
        !/(?:^|\/)vendor\//.test(relativeTo(dir, f)),
    )
    .sort(byDepth)
    .slice(0, MAX_SOURCE_FILES);

  for (const file of goFiles) {
    const raw = (await read(file)) ?? "";
    const rel = relativeTo(dir, file);
    if (/^[ \t]*\/\/[ \t]*#cgo\b/m.test(raw)) {
      cgoEvidence.add(`#cgo directive in ${rel}`);
    }
    const stripped = stripComments(raw, "js");
    if (/^[ \t]*package[ \t]+main\b/m.test(stripped)) {
      mainDirs.add(dirnameRel(rel));
    }
    if (/(?:^[ \t]*import[ \t]+"C"(?:[ \t;]|$)|^[ \t]*"C"[ \t]*$)/m.test(stripped)) {
      cgoEvidence.add(`import "C" in ${rel}`);
    }
    if (goModText.includes("gorm.io/gorm") && /\.AutoMigrate\s*\(/.test(stripped)) {
      migrations.add("gorm-automigrate");
    }
    if (/\bgoose\.Up(?:Context)?\s*\(/.test(stripped)) {
      migrations.add("goose");
    }
    if (goModText.includes("golang-migrate/migrate") && /\bmigrate\.New\w*\s*\(/.test(stripped)) {
      migrations.add("golang-migrate");
    }
  }

  // Also check SQL migration files for goose / golang-migrate.
  const sqlFiles = files.filter((f) => isWithin(dir, f) && f.endsWith(".sql"));
  for (const file of sqlFiles) {
    if (/^\d+_[\w.-]+\.up\.sql$/.test(basenameRel(file))) {
      migrations.add("golang-migrate");
    } else if (!migrations.has("goose")) {
      const sql = (await read(file)) ?? "";
      if (/^[ \t]*--[ \t]*\+goose[ \t]+Up\b/im.test(sql)) migrations.add("goose");
    }
  }

  signals.mainPackages = sortStrings(mainDirs);
  signals.cgoEvidence = sortStrings(cgoEvidence);
  signals.cgoNeeded = signals.cgoEvidence.length > 0;
  signals.migrations = sortStrings(migrations) as GoMigrationTool[];
  return signals;
}

/** Detects Rust Cargo.toml metadata, web frameworks, binary targets, migrations, and toolchain. */
export async function detectRustRuntime(root: string, appDir = "."): Promise<RustRuntimeSignals> {
  const { files } = await listProjectFiles(root);
  return detectRustRuntimeWithFiles(root, normalizeAppDir(appDir), files);
}

async function detectRustRuntimeWithFiles(
  root: string,
  dir: string,
  files: readonly string[],
): Promise<RustRuntimeSignals> {
  const fileSet = new Set(files);
  const read = makeReader(root);

  const signals: RustRuntimeSignals = {
    hasCargoToml: false,
    binaryNames: [],
    workspace: false,
    frameworks: [],
    migrations: [],
  };

  const folders = dir === "." ? ["."] : [dir, "."];
  const rootCargoPath = folders.map((f) => joinRel(f, "Cargo.toml")).find((p) => fileSet.has(p));
  if (rootCargoPath === undefined) return signals;

  signals.hasCargoToml = true;
  const cargoDir = dirnameRel(rootCargoPath);
  const rootToml = parseTomlSafe(await read(rootCargoPath));

  if (isRecord(rootToml?.package) && typeof rootToml.package.name === "string") {
    signals.packageName = rootToml.package.name;
  }
  signals.workspace = isRecord(rootToml?.workspace);

  // Collect all Cargo.toml files within cargoDir (root + workspace members).
  const cargoPaths = files
    .filter((f) => isWithin(cargoDir, f) && basenameRel(f) === "Cargo.toml")
    .sort(byDepth);

  const units = await readUnits(cargoPaths, read);
  const depNames = new Set<string>();
  const sqlxFeatures = new Set<string>();
  for (const unit of units) {
    for (const dep of unit.dependencies) {
      if (dep.ecosystem !== "cargo" || dep.dev) continue;
      depNames.add(dep.name);
      if (dep.name === "sqlx") {
        for (const extra of dep.extras) sqlxFeatures.add(extra);
      }
    }
  }

  signals.frameworks = RUST_FRAMEWORKS.filter((fw) => depNames.has(fw));

  // Binary target names across the root and member crates.
  const bins = new Set<string>();
  for (const cargoPath of cargoPaths) {
    const parsed = cargoPath === rootCargoPath ? rootToml : parseTomlSafe(await read(cargoPath));
    if (!parsed) continue;
    const crateDir = dirnameRel(cargoPath);
    if (Array.isArray(parsed.bin)) {
      for (const entry of parsed.bin) {
        if (isRecord(entry) && typeof entry.name === "string") bins.add(entry.name);
      }
    }
    if (
      isRecord(parsed.package) &&
      typeof parsed.package.name === "string" &&
      fileSet.has(joinRel(crateDir, "src/main.rs"))
    ) {
      bins.add(parsed.package.name);
    }
  }
  signals.binaryNames = sortStrings(bins);

  // Migrations: SQLx, Diesel, SeaORM.
  const migrations = new Set<RustMigrationTool>();
  if (
    depNames.has("sqlx") &&
    (sqlxFeatures.has("migrate") ||
      files.some((f) => isWithin(cargoDir, f) && /(?:^|\/)migrations\/\d+_[^/]+\.sql$/.test(f)))
  ) {
    migrations.add("sqlx");
  }
  if (
    depNames.has("diesel") ||
    depNames.has("diesel_migrations") ||
    fileSet.has(joinRel(cargoDir, "diesel.toml"))
  ) {
    if (
      depNames.has("diesel_migrations") ||
      fileSet.has(joinRel(cargoDir, "diesel.toml")) ||
      files.some((f) => isWithin(cargoDir, f) && /(?:^|\/)[^/]+\/up\.sql$/.test(f))
    ) {
      migrations.add("diesel");
    }
  }
  if (
    depNames.has("sea-orm-migration") ||
    files.some(
      (f) => isWithin(cargoDir, f) && /(?:^|\/)migration\/src\/m\d{8}_\d{6}_\w+\.rs$/.test(f),
    )
  ) {
    migrations.add("sea-orm");
  }
  signals.migrations = sortStrings(migrations) as RustMigrationTool[];

  // Rust version from rust-toolchain.toml, rust-toolchain, or Cargo.toml rust-version.
  const toolchainToml = parseTomlSafe(await read(joinRel(cargoDir, "rust-toolchain.toml")));
  const legacyToolchain = await read(joinRel(cargoDir, "rust-toolchain"));
  const legacyToml = parseTomlSafe(legacyToolchain);
  const channelFromToml = (doc: Record<string, unknown> | undefined) =>
    isRecord(doc?.toolchain) && typeof doc.toolchain.channel === "string"
      ? doc.toolchain.channel
      : undefined;
  const rustVersion =
    channelFromToml(toolchainToml) ??
    channelFromToml(legacyToml) ??
    firstLine(legacyToolchain) ??
    (isRecord(rootToml?.package) && typeof rootToml.package["rust-version"] === "string"
      ? rootToml.package["rust-version"]
      : undefined);
  if (rustVersion !== undefined) signals.rustVersion = rustVersion;

  return signals;
}

/** Extracts the highest `netX.Y` version from `<TargetFramework>` or `<TargetFrameworks>`. */
function dotnetTargetFramework(csprojText: string): string | undefined {
  const single = capture(csprojText, /<TargetFramework>\s*net(\d+\.\d+)\s*</i);
  if (single !== undefined) return single;
  const multi = capture(csprojText, /<TargetFrameworks>\s*([^<]+?)\s*<\/TargetFrameworks>/i);
  if (multi === undefined) return undefined;
  const versions = [...multi.matchAll(/\bnet(\d+)\.(\d+)\b/gi)]
    .map((m) => ({ major: Number(m[1]), minor: Number(m[2]), raw: `${m[1]}.${m[2]}` }))
    .sort((a, b) => b.major - a.major || b.minor - a.minor);
  return versions[0]?.raw;
}

/** Detects .NET projects, ASP.NET Core / Kestrel, `PublishAot`, EF Core, and TargetFramework. */
export async function detectDotnetRuntime(
  root: string,
  appDir = ".",
): Promise<DotnetRuntimeSignals> {
  const { files } = await listProjectFiles(root);
  return detectDotnetRuntimeWithFiles(root, normalizeAppDir(appDir), files);
}

async function detectDotnetRuntimeWithFiles(
  root: string,
  dir: string,
  files: readonly string[],
): Promise<DotnetRuntimeSignals> {
  const read = makeReader(root);

  const signals: DotnetRuntimeSignals = {
    projects: [],
    kestrel: false,
    publishAot: false,
    efCore: false,
  };

  const allCsproj = files.filter((f) => isWithin(dir, f) && f.endsWith(".csproj")).sort(byDepth);
  if (allCsproj.length === 0) return signals;

  const projectInfos: { path: string; text: string; isWeb: boolean; isTest: boolean }[] = [];
  for (const path of allCsproj) {
    const text = (await read(path)) ?? "";
    const isTest =
      /\.Tests?\.csproj$/i.test(path) ||
      /<IsTestProject>\s*true\s*</i.test(text) ||
      /\bInclude\s*=\s*"Microsoft\.NET\.Test\.Sdk"/i.test(text);
    const isWeb =
      /\bSdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/i.test(text) ||
      /\bInclude\s*=\s*"Microsoft\.AspNetCore\.App"/i.test(text);
    projectInfos.push({ path, text, isWeb, isTest });
  }

  const nonTest = projectInfos.filter((p) => !p.isTest);
  signals.projects = sortStrings(nonTest.map((p) => p.path));

  const primary = nonTest.find((p) => p.isWeb) ?? nonTest[0];
  if (primary === undefined) return signals;

  signals.webProject = primary.path;
  signals.assemblyName =
    capture(primary.text, /<AssemblyName>\s*([^<]+?)\s*<\/AssemblyName>/i) ??
    basenameRel(primary.path).replace(/\.csproj$/i, "");

  const targetFramework = dotnetTargetFramework(primary.text);
  if (targetFramework !== undefined) signals.targetFramework = targetFramework;

  // Kestrel: Microsoft.NET.Sdk.Web, AspNetCore FrameworkReference, or Program.cs builder.
  let kestrel = primary.isWeb;
  if (!kestrel) {
    const programCs = joinRel(dirnameRel(primary.path), "Program.cs");
    const programText = await read(programCs);
    if (
      programText !== undefined &&
      /\b(?:WebApplication\.Create(?:Slim)?Builder|UseKestrel)\b/.test(programText)
    ) {
      kestrel = true;
    }
  }
  signals.kestrel = kestrel;

  // PublishAot: project-level setting takes precedence over Directory.Build.props (including explicit false).
  const projectAot = capture(primary.text, /<PublishAot>\s*(true|false)\s*<\/PublishAot>/i);
  let publishAot = projectAot?.toLowerCase() === "true";
  if (projectAot === undefined) {
    const propsDirs = new Set([dirnameRel(primary.path), dir, "."]);
    for (const propsDir of propsDirs) {
      const propsText = await read(joinRel(propsDir, "Directory.Build.props"));
      const propsAot = capture(propsText, /<PublishAot>\s*(true|false)\s*<\/PublishAot>/i);
      if (propsAot !== undefined) {
        publishAot = propsAot.toLowerCase() === "true";
        break;
      }
    }
  }
  signals.publishAot = publishAot;

  // EF Core: package reference in any non-test project, or Migrations/*ModelSnapshot.cs.
  signals.efCore =
    nonTest.some((p) => /Microsoft\.EntityFrameworkCore/i.test(p.text)) ||
    files.some((f) => isWithin(dir, f) && /(?:^|\/)Migrations\/\w+ModelSnapshot\.cs$/.test(f));

  return signals;
}

/** Detects compiled & JVM/CLR runtime signals for Java/Kotlin, Go, Rust, and .NET in `appDir`. */
export async function detectCompiledRuntime(
  root: string,
  appDir = ".",
): Promise<CompiledRuntimeSignals> {
  const dir = normalizeAppDir(appDir);
  const { files } = await listProjectFiles(root);
  const [java, go, rust, dotnet] = await Promise.all([
    detectJavaRuntimeWithFiles(root, dir, files),
    detectGoRuntimeWithFiles(root, dir, files),
    detectRustRuntimeWithFiles(root, dir, files),
    detectDotnetRuntimeWithFiles(root, dir, files),
  ]);
  return { java, go, rust, dotnet };
}
