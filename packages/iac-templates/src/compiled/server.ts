/**
 * Feature 088's compiled & JVM/CLR runtime integration on servers, Portainer stacks, Swarm, and
 * `kamal-proxy`: active ONLY when `app.build.builder === "generated-dockerfile"` and
 * `app.build.runtime.language` is `"java" | "go" | "rust" | "dotnet"`.
 *
 * Plans using `railpack`, `buildpacks`, or `own-dockerfile` receive none of these settings, so
 * their rendered Compose files and deploy steps stay byte-identical (SC-8801).
 */
import { type DeployPlan, webProcessOf } from "@opscrew/plan-schema";

/** Languages covered by feature 088's hardened multi-stage Dockerfiles. */
export type CompiledRuntimeLanguage = "java" | "go" | "rust" | "dotnet";

const COMPILED_LANGUAGES = new Set<string>(["java", "go", "rust", "dotnet"]);

/**
 * Seconds Docker's `stop_grace_period` adds on top of `deploy.drainSeconds` for hardened compiled
 * and JVM/CLR runtimes, giving PID 1 time to finish draining requests and flushing connections
 * before Docker sends SIGKILL.
 */
export const COMPILED_STOP_BUFFER_SECONDS = 10;

/** Non-root `uid:gid` of Google distroless `:nonroot` images (Java, Go, Rust). */
export const DISTROLESS_NONROOT_USER = "65532:65532";

/** Non-root `uid:gid` of Microsoft's `.NET` chiseled runtime images (`app` user). */
export const DOTNET_CHISELED_USER = "1654:1654";

/** Private `/tmp` tmpfs mount for distroless containers (`uid=65532`). */
export const DISTROLESS_TMPFS = "/tmp:mode=0700,uid=65532,gid=65532";

/** Private `/tmp` tmpfs mount for .NET chiseled containers (`uid=1654`). */
export const DOTNET_CHISELED_TMPFS = "/tmp:mode=0700,uid=1654,gid=1654";

/**
 * Returns the compiled runtime language when `plan` uses OpsCrew's hardened multi-stage Dockerfile
 * (`builder: "generated-dockerfile"` and language `java | go | rust | dotnet`); otherwise
 * `undefined` (preserving byte-identical output for Railpack, Buildpacks, and `own-dockerfile`).
 */
export function compiledRuntimeLanguageOf(plan: DeployPlan): CompiledRuntimeLanguage | undefined {
  const build = plan.app.build;
  if (build?.builder !== "generated-dockerfile") return undefined;
  const lang = build.runtime.language;
  return COMPILED_LANGUAGES.has(lang) ? (lang as CompiledRuntimeLanguage) : undefined;
}

/**
 * Computes Go's `GOMEMLIMIT` soft memory limit as 85% of the container's plan memory budget
 * (`app.memoryMb`), formatted as `<MiB>MiB` (Go runtime syntax). Distroless containers have no
 * shell entrypoint to inspect cgroup memory at startup, so OpsCrew derives `GOMEMLIMIT` directly
 * from the plan.
 */
export function goMemLimit(memoryMb: number): string {
  return `${Math.max(1, Math.floor(memoryMb * 0.85))}MiB`;
}

/**
 * Stop grace period in seconds for a hardened compiled/JVM/CLR app: `drainSeconds + 10s`.
 */
export function compiledStopGraceSeconds(drainSeconds: number): number {
  return drainSeconds + COMPILED_STOP_BUFFER_SECONDS;
}

/**
 * Runtime environment variables injected into the Compose service for a hardened compiled/JVM/CLR
 * image (empty for Railpack, Buildpacks, `own-dockerfile`, and other languages).
 * - Go: plan-derived `GOMEMLIMIT` (85% of `app.memoryMb`).
 * - Java web apps: `SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE` aligned to `deploy.drainSeconds`.
 * - .NET web apps: `ASPNETCORE_HTTP_PORTS` aligned to the web process port.
 */
export function compiledRuntimeEnvironment(plan: DeployPlan): Record<string, string> {
  const lang = compiledRuntimeLanguageOf(plan);
  if (lang === undefined) return {};
  const web = webProcessOf(plan);
  switch (lang) {
    case "go":
      return { GOMEMLIMIT: goMemLimit(plan.app.memoryMb) };
    case "java":
      return web === undefined
        ? {}
        : { SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE: `${plan.deploy.drainSeconds}s` };
    case "dotnet":
      return web === undefined ? {} : { ASPNETCORE_HTTP_PORTS: String(web.port) };
    case "rust":
      return {};
  }
}

/**
 * Hardened filesystem fields for Compose on a server or Portainer stack: `read_only: true` and a
 * private `/tmp` tmpfs owned by the runtime image's non-root user (`65532` for distroless, `1654`
 * for .NET chiseled). Empty for Railpack, Buildpacks, `own-dockerfile`, and other languages.
 */
export function compiledRuntimeSecurity(plan: DeployPlan): {
  read_only?: true;
  tmpfs?: string[];
} {
  const lang = compiledRuntimeLanguageOf(plan);
  if (lang === undefined) return {};
  return {
    read_only: true,
    tmpfs: [lang === "dotnet" ? DOTNET_CHISELED_TMPFS : DISTROLESS_TMPFS],
  };
}

/**
 * `read_only: true` for Swarm stacks (where `docker stack deploy` rejects inline `tmpfs` mount
 * options), empty for non-hardened or non-compiled plans.
 */
export function compiledSwarmSecurity(plan: DeployPlan): { read_only?: true } {
  return compiledRuntimeLanguageOf(plan) === undefined ? {} : { read_only: true };
}

/**
 * Flags added to `kamal-proxy deploy` for a hardened compiled/JVM/CLR app: `--forward-headers`, so
 * `kamal-proxy` passes Caddy's `X-Forwarded-For` and `X-Forwarded-Proto` headers through to
 * Spring Boot (`SERVER_FORWARD_HEADERS_STRATEGY=framework`), ASP.NET Core (`ForwardedHeaders`),
 * Go, and Rust. Empty for Railpack, Buildpacks, `own-dockerfile`, and other languages (SC-8801).
 */
export function compiledKamalProxyFlags(plan: DeployPlan): string {
  return compiledRuntimeLanguageOf(plan) === undefined ? "" : " --forward-headers";
}
