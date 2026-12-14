# Research: Compiled & JVM/CLR Native Runtime Hardening — Java/Kotlin, Go, Rust & .NET (088)

**Date:** 2026-12-14 · **Sources:** Official documentation (OpenJDK/Temurin, Distroless Java, Spring Boot, Quarkus, Go runtime, Rust/Cargo, .NET Kestrel/Chiseled, OpsCrew codebase).

## 1. Current State in OpsCrew (`0.2.17`)

- **Already supported:** `go`, `rust`, `java`, and `dotnet` exist in `RuntimeLanguageSchema` and build via **Railpack**, with language/version detection in `packages/detect`.
- **Missing:** Dedicated hardened multi-stage Dockerfiles in `packages/iac-templates/src/docker/` with minimal distroless/chiseled runtime images and cgroup-aware runtime memory/GC/thread tuning (preventing container OOM kills and eliminating build toolchains from production images).

## 2. Runtime Decisions & Hardening

- **Java / Kotlin (`java`):**
  - Multi-stage Maven/Gradle builder → digest-pinned **`gcr.io/distroless/java21-debian12:nonroot`** (true zero-shell distroless JRE; optional GraalVM Native Image on `distroless/base-debian12:nonroot`).
  - Container-aware JVM flags: `-XX:MaxRAMPercentage=75.0 -XX:InitialRAMPercentage=50.0 -XX:+ExitOnOutOfMemoryError` (drop obsolete `-XX:+UseContainerSupport` and `-Djava.security.egd`, which are default/obsolete on JDK 21+).
  - Detect Spring Boot embedded server (`tomcat` / `undertow` / `jetty` / `netty` WebFlux), Quarkus, Micronaut, Ktor; enforce `SERVER_SHUTDOWN=graceful`, `SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE=<drainSeconds>s`, and `SERVER_FORWARD_HEADERS_STRATEGY=framework` (trusted proxies behind `Caddy → kamal-proxy --forward-headers`); detect Flyway/Liquibase migrations.
- **Go (`go`):**
  - Multi-stage `golang:1.2x-alpine` (`CGO_ENABLED=0`, `-trimpath`, `-ldflags="-s -w"`) → digest-pinned `gcr.io/distroless/static-debian12:nonroot` (zero shell, zero package manager).
  - Because Go has no built-in cgroup-aware `GOMEMLIMIT` (only `GOMAXPROCS` is cgroup-aware in Go 1.25+) and distroless has no shell entrypoint, render **`GOMEMLIMIT`** from the plan's memory budget (`85%` of `app.resources.memoryMb`) at render/deploy time (or document optional `automemlimit`). Fixture tests verify `signal.Notify(SIGTERM)` graceful drain directly as PID 1.
- **Rust (`rust`):**
  - Multi-stage `rust:1.xx-slim` with `cargo-chef` dependency caching → digest-pinned `gcr.io/distroless/cc-debian12:nonroot` (zero shell, zero `rustc`/`cargo`).
  - Detect Axum, Actix-web, Rocket, Poem, and SQLx/Diesel migrations; fixture tests verify PID 1 `SIGTERM` graceful drain.
- **.NET (`dotnet`):**
  - Multi-stage `mcr.microsoft.com/dotnet/sdk:8.0`/`9.0` → digest-pinned `mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled` (Microsoft's official non-root distroless image, `uid 1654`, zero shell; or `runtime-deps:*-noble-chiseled` for Native AOT).
  - Set `ASPNETCORE_HTTP_PORTS=8080`, `DOTNET_EnableDiagnostics=0`, **`DOTNET_GCHeapHardLimitPercent=0x4B`** (hex for `75%` — .NET parses this env var as hexadecimal, NOT decimal!), configure `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` with `KnownNetworks` guidance for `kamal-proxy`/cloud LB, and detect EF Core migrations.
- **Drain & backward compatibility:** All 4 runtimes enforce `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer` and `kamal-proxy --forward-headers`, with PID 1 `SIGTERM` drain verified in every fixture smoke test. Existing Railpack plans remain byte-identical when `builder: "railpack"`.
