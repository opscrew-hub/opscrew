# Tasks: Compiled & JVM/CLR Native Runtime Hardening (088)

## Wave 1: Detection & Schema

- [ ] **T8801** Extend detection for Java/Kotlin (Spring Boot/Quarkus/Micronaut/Ktor, Flyway/Liquibase), Go (`CGO` needs), Rust (Axum/Actix/Rocket, SQLx/Diesel), and .NET (Kestrel, `PublishAot`, EF Core) in `packages/detect` + unit tests
- [ ] **T8802** Add optional language-scoped build fields (`jvmMaxRamPercentage`, `goCgoEnabled`, `dotnetNativeAot`, `javaNativeImage`) + validation (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Pins & Hardened Multi-Stage Renderers

- [ ] **T8803** Pin multi-arch digests (`gcr.io/distroless/java21-debian12:nonroot`, `golang`, `rust`, `distroless`, `dotnet` chiseled) in `packages/iac-templates/src/pins.ts` + SC-8801 Railpack byte-identical regression test
- [ ] **T8804** Implement hardened Java/Kotlin (distroless JRE, `-XX:MaxRAMPercentage=75.0`, `SERVER_SHUTDOWN=graceful`, `SERVER_FORWARD_HEADERS_STRATEGY=framework`) & .NET (Kestrel chiseled non-root, `DOTNET_GCHeapHardLimitPercent=0x4B`, `ForwardedHeaders`/`KnownNetworks`, Native AOT) renderers + fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, PID 1 `SIGTERM` drain) smoke tests
- [ ] **T8805** Implement hardened Go (`CGO_ENABLED=0`, distroless, plan-derived `GOMEMLIMIT`) & Rust (`cargo-chef`, distroless `cc`) renderers + fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, PID 1 `SIGTERM` drain) smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8806** Add JVM/Go/Rust/.NET SecOps checks (JDWP/JMX debug ports, `ASPNETCORE_ENVIRONMENT=Development`, SDKs in final stage) in `packages/secops` + unit tests
- [ ] **T8807** Wire Java/Kotlin, Go, Rust, and .NET hardened Dockerfile proposals in `packages/agents` (`analyze`, `design`, `adapt`), and write `docs/guide/compiled-runtimes.md`
