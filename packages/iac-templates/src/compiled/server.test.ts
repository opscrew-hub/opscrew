import { type AppBuild, DeployPlanSchema, type RuntimeLanguage } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { designProbe, testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target/stack";
import { renderDeployment } from "../render";
import { renderCompose } from "../runtime";
import { renderSwarmStack } from "../swarm/stack";
import {
  COMPILED_STOP_BUFFER_SECONDS,
  compiledKamalProxyFlags,
  compiledRuntimeEnvironment,
  compiledRuntimeLanguageOf,
  compiledRuntimeSecurity,
  DISTROLESS_TMPFS,
  DOTNET_CHISELED_TMPFS,
  goMemLimit,
} from "./server";

function compiledPlan(
  language: Extract<RuntimeLanguage, "java" | "go" | "rust" | "dotnet">,
  options: {
    builder?: AppBuild["builder"];
    memoryMb?: number;
    drainSeconds?: number;
    port?: number;
    where?: "hetzner" | "portainer";
    noWeb?: boolean;
  } = {},
) {
  const builder = options.builder ?? "generated-dockerfile";
  const base = options.where === "portainer" ? portainerTestPlan() : testPlan();
  const versions = { java: "21", go: "1.26", rust: "1.98", dotnet: "10.0" } as const;
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      memoryMb: options.memoryMb ?? 512,
      ...(options.noWeb
        ? {
            port: undefined,
            healthPath: undefined,
            healthCheck: { kind: "process" },
          }
        : { port: options.port ?? 8080, healthPath: "/health" }),
      build: {
        builder,
        chosen: "auto",
        reason: "feature 088 test",
        runtime: { language, version: versions[language] },
        probe: designProbe(builder, language),
      },
    },
    deploy: {
      ...base.deploy,
      ...(options.noWeb ? { strategy: "recreate" as const } : {}),
      ...(options.drainSeconds === undefined ? {} : { drainSeconds: options.drainSeconds }),
    },
  });
}

describe("compiled runtime server integration (088)", () => {
  it("computes Go GOMEMLIMIT as 85% of app.memoryMb", () => {
    expect(goMemLimit(512)).toBe("435MiB");
    expect(goMemLimit(1024)).toBe("870MiB");
    expect(goMemLimit(256)).toBe("217MiB");
    expect(goMemLimit(1)).toBe("1MiB");
  });

  it("activates only for generated-dockerfile on java, go, rust, dotnet", () => {
    for (const lang of ["java", "go", "rust", "dotnet"] as const) {
      expect(compiledRuntimeLanguageOf(compiledPlan(lang))).toBe(lang);
      expect(
        compiledRuntimeLanguageOf(compiledPlan(lang, { builder: "railpack" })),
      ).toBeUndefined();
      expect(
        compiledRuntimeLanguageOf(compiledPlan(lang, { builder: "own-dockerfile" })),
      ).toBeUndefined();
    }
    expect(compiledRuntimeLanguageOf(testPlan())).toBeUndefined();
  });

  it("sets read_only, cap_drop ALL, private /tmp tmpfs, stop_grace_period, and runtime env in server Compose", () => {
    const goPlan = compiledPlan("go", { memoryMb: 1024, drainSeconds: 30 });
    const goCompose = parse(renderCompose(goPlan).content) as {
      services: { app: Record<string, unknown> };
    };
    expect(goCompose.services.app.read_only).toBe(true);
    expect(goCompose.services.app.cap_drop).toEqual(["ALL"]);
    expect(goCompose.services.app.tmpfs).toEqual([DISTROLESS_TMPFS]);
    expect(goCompose.services.app.stop_grace_period).toBe(`${30 + COMPILED_STOP_BUFFER_SECONDS}s`);
    expect(goCompose.services.app.environment).toMatchObject({
      PORT: "8080",
      GOMEMLIMIT: "870MiB",
    });

    const dotnetPlan = compiledPlan("dotnet", { port: 8081, drainSeconds: 20 });
    const dotnetCompose = parse(renderCompose(dotnetPlan).content) as {
      services: { app: Record<string, unknown> };
    };
    expect(dotnetCompose.services.app.read_only).toBe(true);
    expect(dotnetCompose.services.app.tmpfs).toEqual([DOTNET_CHISELED_TMPFS]);
    expect(dotnetCompose.services.app.stop_grace_period).toBe(
      `${20 + COMPILED_STOP_BUFFER_SECONDS}s`,
    );
    expect(dotnetCompose.services.app.environment).toMatchObject({
      PORT: "8081",
      ASPNETCORE_HTTP_PORTS: "8081",
    });

    const javaPlan = compiledPlan("java", { drainSeconds: 45 });
    const javaCompose = parse(renderCompose(javaPlan).content) as {
      services: { app: Record<string, unknown> };
    };
    expect(javaCompose.services.app.environment).toMatchObject({
      PORT: "8080",
      SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE: "45s",
    });
  });

  it("omits HTTP env vars for non-web Java and .NET apps", () => {
    expect(compiledRuntimeEnvironment(compiledPlan("java", { noWeb: true }))).toEqual({});
    expect(compiledRuntimeEnvironment(compiledPlan("dotnet", { noWeb: true }))).toEqual({});
    expect(compiledRuntimeEnvironment(compiledPlan("go", { noWeb: true, memoryMb: 512 }))).toEqual({
      GOMEMLIMIT: "435MiB",
    });
  });

  it("adds --forward-headers to kamal-proxy deploy only for hardened compiled plans", () => {
    const plan = compiledPlan("java", { drainSeconds: 35 });
    expect(compiledKamalProxyFlags(plan)).toBe(" --forward-headers");
    const files = renderDeployment(plan, testContext());
    const deployFile = files.find((f) => f.content.includes("kamal-proxy deploy"))?.content ?? "";
    expect(deployFile).toContain("--forward-headers");
    expect(deployFile).toContain("--drain-timeout 35s");

    const railpack = compiledPlan("java", { builder: "railpack" });
    expect(compiledKamalProxyFlags(railpack)).toBe("");
    expect(compiledRuntimeSecurity(railpack)).toEqual({});
  });

  it("applies read_only/tmpfs in Portainer and omits read_only in Swarm while keeping stop_grace_period and env (B2)", () => {
    const portainer = compiledPlan("rust", { where: "portainer", drainSeconds: 25 });
    const pDoc = parse(
      renderPortainerStack(portainer, testContext({ cloudflare: testCloudflareAccount() })).content,
    ) as { services: { app: Record<string, unknown> } };
    expect(pDoc.services.app.read_only).toBe(true);
    expect(pDoc.services.app.tmpfs).toEqual([DISTROLESS_TMPFS]);
    expect(pDoc.services.app.stop_grace_period).toBe(`${25 + COMPILED_STOP_BUFFER_SECONDS}s`);

    const swarmGoBase = compiledPlan("go", { memoryMb: 512, drainSeconds: 20 });
    const swarmGoPlan = DeployPlanSchema.parse({
      ...swarmGoBase,
      services: [],
      deploy: { ...swarmGoBase.deploy, snapshots: undefined },
    });
    const swarmGo = parse(
      renderSwarmStack(swarmGoPlan, testContext(), {
        dataNodeId: "a".repeat(25),
        configs: "file",
      }).stack.content,
    ) as { services: { app: Record<string, unknown> } };
    expect(swarmGo.services.app.read_only).toBeUndefined();
    expect(swarmGo.services.app.cap_drop).toEqual(["ALL"]);
    expect(swarmGo.services.app.stop_grace_period).toBe(`${20 + COMPILED_STOP_BUFFER_SECONDS}s`);
    expect(swarmGo.services.app.environment).toMatchObject({ GOMEMLIMIT: "435MiB" });

    // Java on Swarm: no read_only (docker stack deploy cannot mount a writable /tmp tmpfs with
    // uid/mode for Spring Boot embedded Tomcat's java.io.tmpdir), while keeping drain & env.
    const swarmJavaBase = compiledPlan("java", { memoryMb: 1024, drainSeconds: 35 });
    const swarmJavaPlan = DeployPlanSchema.parse({
      ...swarmJavaBase,
      services: [],
      deploy: { ...swarmJavaBase.deploy, snapshots: undefined },
    });
    const swarmJava = parse(
      renderSwarmStack(swarmJavaPlan, testContext(), {
        dataNodeId: "a".repeat(25),
        configs: "file",
      }).stack.content,
    ) as { services: { app: Record<string, unknown> } };
    expect(swarmJava.services.app.read_only).toBeUndefined();
    expect(swarmJava.services.app.cap_drop).toEqual(["ALL"]);
    expect(swarmJava.services.app.stop_grace_period).toBe(`${35 + COMPILED_STOP_BUFFER_SECONDS}s`);
    expect(swarmJava.services.app.environment).toMatchObject({
      SPRING_LIFECYCLE_TIMEOUT_PER_SHUTDOWN_PHASE: "35s",
    });
  });
});
