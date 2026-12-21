# Compiled and JVM/CLR runtimes: Java/Kotlin, .NET, Go, and Rust

OpsCrew provides optional hardened multi-stage Dockerfiles (`builder: generated-dockerfile`) for
**Java/Kotlin**, **.NET**, **Go**, and **Rust** applications, built on digest-pinned zero-shell
distroless and Microsoft chiseled runtime images with cgroup-aware memory limits and graceful
`SIGTERM` drain.

Existing plans using `railpack`, `buildpacks`, or `own-dockerfile` remain **byte-identical** unless
you explicitly opt into `builder: generated-dockerfile` (or set one of the language-scoped build
options below).

## Opting into a hardened Dockerfile

Set `app.build.builder: generated-dockerfile` in `opscrew/declared.yaml`:

```yaml
schemaVersion: 1
app:
  build:
    builder: generated-dockerfile
```

Or pass a language-scoped option directly to `npx opscrew design`:

```bash
# Java/Kotlin (custom heap limit or GraalVM Native Image)
npx opscrew design --set build.jvmMaxRamPercentage=75
npx opscrew design --set build.javaNativeImage=true

# Go (opt into CGO when using SQLite/C bindings)
npx opscrew design --set build.goCgoEnabled=true

# .NET (opt into Native AOT on runtime-deps-chiseled)
npx opscrew design --set build.dotnetNativeAot=true
```

Then run `npx opscrew adapt` to write the generated `Dockerfile` and `.dockerignore`, and
`npx opscrew provision` to deploy.

> [!NOTE]
> All four compiled build options (`jvmMaxRamPercentage`, `javaNativeImage`, `goCgoEnabled`,
> `dotnetNativeAot`) are hash-bound parts of `opscrew/plan.yaml`. OpsCrew refuses them on
> `own-dockerfile` (OpsCrew never rewrites your own Dockerfile) and on user-chosen `railpack` or
> `buildpacks` plans.

## What every hardened image enforces

Across server, Portainer, and Swarm deployments, every hardened compiled/JVM/CLR plan enables:

- **Zero-shell, zero-compiler runtime images (`amd64` and `arm64`):** Build toolchains (`jdk`,
  `maven`, `gradle`, `golang`, `rust`/`cargo`, `dotnet/sdk`) stay strictly inside the builder stage.
  Only the compiled binary or runnable JAR enters the digest-pinned final stage.
- **Non-root and read-only root filesystem:** Runs as `uid 65532:65532` (Google distroless
  `:nonroot`) or `uid 1654:1654` (Microsoft `.NET` chiseled `app` user) with `cap_drop: ["ALL"]`,
  `no-new-privileges`, `read_only: true`, and a private `/tmp` tmpfs owned by that user.
- **PID 1 graceful `SIGTERM` drain:** Exec-form `ENTRYPOINT` starts your server directly as PID 1
  (no shell wrapper), and Docker's `stop_grace_period` is set to `deploy.drainSeconds + 10s` so
  in-flight HTTP requests finish cleanly before `SIGKILL`.
- **Reverse-proxy headers:** `kamal-proxy` is deployed with `--forward-headers`, passing Caddy's
  `X-Forwarded-For` and `X-Forwarded-Proto` headers through to your application.
- **Health checks:** Because distroless and chiseled images intentionally ship no shell or `curl`,
  `app.build.probe` is recorded as `none` and `kamal-proxy` performs the HTTP readiness checks.

---

## Java and Kotlin (`java`)

OpsCrew detects Maven (`pom.xml`, `mvnw`), Gradle (`build.gradle`, `build.gradle.kts`, `gradlew`),
Kotlin, Spring Boot (Tomcat, Undertow, Jetty, and Netty/WebFlux), Quarkus, Micronaut, Ktor,
Flyway/Liquibase migrations, and GraalVM Native Image configuration.

### Base images and JVM memory flags

- **Builder:** Digest-pinned Eclipse Temurin JDK (`17`, `21`, or `25`) when `mvnw`/`gradlew` is
  present, or pinned Maven/Gradle images otherwise.
- **Runtime:** Digest-pinned `gcr.io/distroless/java21-debian12:nonroot` (or Java `17` / `25`).
- **Container-aware heap sizing:** Launches with:

  ```text
  -XX:MaxRAMPercentage=75.0 -XX:InitialRAMPercentage=50.0 -XX:+ExitOnOutOfMemoryError
  ```

  Tune the ceiling (`10`–`95`) with `app.build.jvmMaxRamPercentage` (or
  `--set build.jvmMaxRamPercentage=<n>`). Legacy flags such as `-XX:+UseContainerSupport` (default
  since JDK 10) and `-Djava.security.egd` (unnecessary since JDK 8) are intentionally omitted.
- **Spring Boot graceful shutdown & forwarded headers:** Sets `SERVER_SHUTDOWN=graceful`,
  `SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE=<drainSeconds>s`, and
  `SERVER_FORWARD_HEADERS_STRATEGY=framework` so Spring Boot trusts `X-Forwarded-*` headers from
  `kamal-proxy` and drains in-flight requests cleanly on `SIGTERM`.

### Opt-in GraalVM Native Image

Set `app.build.javaNativeImage: true` (or `--set build.javaNativeImage=true`) on Java `21` or `25`
to compile a GraalVM Native Image (Spring Boot AOT, Quarkus native, or Gradle/Maven native-buildtools)
into `gcr.io/distroless/base-debian12:nonroot`.

---

## .NET and ASP.NET Core (`dotnet`)

OpsCrew detects `*.csproj` projects (skipping test projects), `<AssemblyName>`, `<TargetFramework>`
/ multi-target `<TargetFrameworks>`, ASP.NET Core / Kestrel, `<PublishAot>true</PublishAot>`, and
Entity Framework Core.

### Chiseled images and GC memory limit

- **Builder:** Digest-pinned `mcr.microsoft.com/dotnet/sdk:8.0-noble` or `9.0-noble` (or `10.0`).
- **Runtime:** Digest-pinned `mcr.microsoft.com/dotnet/aspnet:<ver>-noble-chiseled` (non-root
  `uid 1654`, zero shell, zero package manager).
- **Hexadecimal GC heap limit:** Sets `DOTNET_GCHeapHardLimitPercent=0x4B` — **hexadecimal** for
  `75%` (the .NET runtime parses `DOTNET_GCHeapHardLimitPercent` in base 16, so `0x4B` = 75%,
  whereas `75` would mean `0x75` = 117%!). Also sets `DOTNET_EnableDiagnostics=0`,
  `ASPNETCORE_ENVIRONMENT=Production`, and `ASPNETCORE_HTTP_PORTS=<port>`.
- **Forwarded headers behind `kamal-proxy`:** Sets `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true`.
  Because ASP.NET Core defaults `KnownProxies`/`KnownNetworks` to loopback only, configure
  `ForwardedHeadersOptions` in `Program.cs` to trust OpsCrew's Docker bridge subnet (never clear
  both `KnownNetworks` and `KnownProxies` on an internet-exposed port without Caddy/firewall
  protection).

### Opt-in Native AOT

Set `app.build.dotnetNativeAot: true` (or `--set build.dotnetNativeAot=true`) to publish a
self-contained Native AOT executable onto `mcr.microsoft.com/dotnet/runtime-deps:<ver>-noble-chiseled`.

---

## Go (`go`)

OpsCrew detects `go.mod`, module path, Go version, `package main` directories, CGO usage
(`import "C"`, `#cgo`, and CGO-dependent modules such as `go-sqlite3`), and database migration tools
(`goose`, `golang-migrate`, GORM AutoMigrate).

### Static distroless build and plan-derived `GOMEMLIMIT`

- **Default (`CGO_ENABLED=0`):** Compiles on `golang:<minor>-alpine` with `-trimpath` and
  `-ldflags="-s -w"` into digest-pinned `gcr.io/distroless/static-debian12:nonroot` (zero shell,
  zero libc).
- **Plan-derived `GOMEMLIMIT`:** Because distroless has no shell entrypoint to inspect cgroup memory
  files at startup, OpsCrew computes `GOMEMLIMIT` directly from `app.memoryMb` (`85%` of the plan's
  container memory limit, formatted as `<MiB>MiB`) and renders it into both the Dockerfile and the
  Compose service environment.
- **PID 1 `SIGTERM` drain:** Ensure your `main()` listens for `syscall.SIGTERM` via `signal.Notify`
  and calls `http.Server.Shutdown(ctx)` so in-flight requests complete before `stop_grace_period`.

### Opt-in CGO (`goCgoEnabled`)

If your app links C libraries (for example `github.com/mattn/go-sqlite3`), set
`app.build.goCgoEnabled: true` (or `--set build.goCgoEnabled=true`). OpsCrew switches the builder
to `golang:<minor>-bookworm` (`CGO_ENABLED=1`) and the runtime to
`gcr.io/distroless/base-debian12:nonroot` (matching Debian 12 glibc).

---

## Rust (`rust`)

OpsCrew detects `Cargo.toml` (single crates and workspaces), binary targets (`[[bin]]` /
`[package].name`), web frameworks (`axum`, `actix-web`, `rocket`, `poem`), migration tools
(`sqlx`, `diesel`, `sea-orm`), and Rust toolchain versions (`rust-toolchain.toml`, `rust-version`).

### `cargo-chef` caching and distroless `cc` runtime

- **Builder (`chef` -> `planner` -> `builder`):** Uses digest-pinned `lukemathwalker/cargo-chef`
  on Debian 12 Bookworm to cache compiled crate dependencies across deploys, stripping release debug
  symbols (`CARGO_PROFILE_RELEASE_STRIP=symbols`).
- **Runtime:** Copies only the release binary into digest-pinned
  `gcr.io/distroless/cc-debian12:nonroot` (includes only `libgcc`/`glibc`, zero shell, zero
  `rustc`/`cargo`).
- **Framework ports:** Sets `PORT=<port>` and `RUST_LOG=info` (plus `ROCKET_ADDRESS=0.0.0.0` and
  `ROCKET_PORT=<port>` for Rocket).

---

## Static SecOps checks (`opscrew design`)

During `npx opscrew design`, OpsCrew runs `checkCompiledRuntimeConfig` on **all builders**
(`generated-dockerfile`, `railpack`, `buildpacks`, and `own-dockerfile`) over your generated
Dockerfile (or your own Dockerfile under `builder: own-dockerfile`), start scripts (`*.sh`), JVM
config files (`application*.properties`, `application*.yml`), and .NET config files
(`appsettings.json`, `appsettings.Production.json`). Any **high-severity** finding fails closed
before `opscrew/plan.yaml` is written; unparseable production YAML/JSON configs and findings in
helper scripts not referenced by the Dockerfile or `Procfile` are reported as `medium` warnings:

| Rule ID | Severity | What it blocks |
|---|---|---|
| `compiled-runtime/jvm-jdwp-enabled` | high | `-agentlib:jdwp`, `-Xrunjdwp`, or `EXPOSE 5005` in a Java Dockerfile/script/env |
| `compiled-runtime/jvm-jmx-exposed` | high | Remote or unauthenticated/unencrypted JMX (`com.sun.management.jmxremote`, `authenticate=false`, `ssl=false`, exposed JMX ports `1099`/`9010`/`9999`) |
| `compiled-runtime/dotnet-development-env` | high | `ASPNETCORE_ENVIRONMENT=Development`, `DOTNET_ENVIRONMENT=Development`, or `--environment Development` in production Dockerfiles, scripts, env, or `appsettings*.json` (`appsettings.Development.json` is ignored) |
| `compiled-runtime/sdk-in-final-stage` | high | Build SDKs/compilers (`jdk`, `maven`, `gradle`, `golang`, `rust`, `cargo`, `dotnet/sdk`) used as the final runtime stage base or installed in the final stage chain (builder stages outside the final chain are allowed) |
| `compiled-runtime/config-hardcoded-secret` | high | Plaintext passwords, API keys, JWT signing keys, or connection-string passwords hardcoded in production `application.properties`/`application.yml`/`appsettings.json` (secret values are never printed in findings) |
