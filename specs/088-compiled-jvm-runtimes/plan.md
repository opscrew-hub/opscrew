# Implementation Plan: Compiled & JVM/CLR Native Runtime Hardening (088)

**Feature:** `088`

## Architecture

1. **Wave 1 — Detection & Schema (`@opscrew/detect`, `@opscrew/plan-schema`, `schemas/`):**
   - Extend detection for Java/Kotlin (Spring Boot/Quarkus/Micronaut/Ktor, Flyway/Liquibase), Go,
     Rust (Axum/Actix/Rocket, SQLx/Diesel), and .NET (Kestrel, `PublishAot`, EF Core).
   - Add optional language-scoped build fields + validation (hard schema error on build-time fields
     with `own-dockerfile`, Constitution I) in `packages/plan-schema`; regenerate JSON schemas.
2. **Wave 2 — Pins & 4 Hardened Multi-Stage Renderers (`@opscrew/iac-templates`):**
   - Pin multi-arch digests (`temurin`, `golang`, `rust`, `distroless`, `dotnet` chiseled) in
     `pins.ts` + SC-8801 Railpack byte-identical regression test.
   - Implement hardened multi-stage renderers + fixtures + `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`)
     smoke tests for Java/Kotlin, Go, Rust, and .NET.
3. **Wave 3 — SecOps, Agents Wiring & Docs (`@opscrew/secops`, `@opscrew/agents`, `docs/guide/`):**
   - SecOps checks (JDWP/JMX, `Development` env, SDKs in final stage), `design` wiring, and
     `docs/guide/compiled-runtimes.md`.
