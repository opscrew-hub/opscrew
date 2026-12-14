# Specification: Compiled & JVM/CLR Native Runtime Hardening — Java/Kotlin, Go, Rust & .NET (088)

**Feature:** `088`

## Goal

Give **Java/Kotlin**, **Go**, **Rust**, and **.NET** apps first-class, hardened multi-stage
Dockerfile recipes with distroless/chiseled minimal runtime images, cgroup-aware memory/GC limits,
and graceful `SIGTERM` drain aligned to `kamal-proxy`, while keeping existing Railpack plans
byte-identical (Constitution I & IV).

## Functional Requirements

- **FR-8801 (Detection in `@opscrew/detect`):** Detect Spring Boot (Tomcat/Undertow/Jetty/Netty),
  Quarkus, Micronaut, Ktor, Flyway/Liquibase; Go modules (`go.mod`, main package, `CGO` needs);
  Rust (`Cargo.toml`, Axum/Actix/Rocket, SQLx/Diesel); .NET (`*.csproj`, ASP.NET Core / Kestrel,
  `PublishAot`, EF Core).
- **FR-8802 (Schema in `@opscrew/plan-schema`):** Add optional hash-bound build options on
  `app.build` (`jvmMaxRamPercentage`, `goCgoEnabled`, `dotnetNativeAot`, `javaNativeImage`) with
  strict language validation and hard schema error on build-time fields with `own-dockerfile`
  (Constitution I); regenerate JSON schemas.
- **FR-8803 (Pins & Hardened Multi-Stage Renderers in `@opscrew/iac-templates`):**
  - Pin multi-arch digests (`gcr.io/distroless/java21-debian12:nonroot`, `golang`, `rust`,
    `gcr.io/distroless/static-debian12:nonroot`, `gcr.io/distroless/cc-debian12:nonroot`,
    `mcr.microsoft.com/dotnet/sdk`, `mcr.microsoft.com/dotnet/aspnet:*-noble-chiseled`,
    `runtime-deps:*-noble-chiseled`) in `pins.ts`.
  - Render hardened non-root, `cap_drop: ALL`, `read_only: true`, zero-compiler/zero-shell final
    images with cgroup/plan memory & GC flags (`-XX:MaxRAMPercentage=75.0`, plan-derived
    `GOMEMLIMIT`, `DOTNET_GCHeapHardLimitPercent=0x4B`), `kamal-proxy --forward-headers` +
    framework forwarded-header config (Spring `SERVER_FORWARD_HEADERS_STRATEGY=framework`, ASP.NET
    `ForwardedHeaders`/`KnownNetworks`), `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`
    with PID 1 `SIGTERM` drain verified in fixtures, and SC-8801 byte-identical regression test.
- **FR-8804 (SecOps, Agents Wiring & Docs):**
  - SecOps checks: fail on exposed JVM JMX/JDWP debug ports, `ASPNETCORE_ENVIRONMENT=Development`,
    compilers/SDKs in final runtime stage, or secrets in `application.properties`/`appsettings.json`.
  - Wire `analyze`, `design`, and `docs/guide/compiled-runtimes.md`.

## Success Criteria

- **SC-8801:** Existing `go`/`rust`/`java`/`dotnet` Railpack plans render byte-identically.
- **SC-8802:** Spring Boot, Go HTTP, Rust Axum, and ASP.NET Core (Kestrel) fixtures pass offline
  unit tests + `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, non-root, `cap_drop: ALL`,
  `read_only: true`, HTTP 200, `SIGTERM` drain).
- **SC-8803:** Zero secrets or SDK toolchains in final image layers (Constitution IV).
