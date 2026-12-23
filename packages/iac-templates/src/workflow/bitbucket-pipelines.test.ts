// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and Bitbucket Pipelines syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { findExecutable } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import {
  bitbucketEnvironmentName,
  bitbucketImageBase,
  renderBitbucketPipeline,
} from "./bitbucket-pipelines";
import { deploySecretNamesFor, renderWorkflowFiles } from "./index";

const SH_BIN = findExecutable("sh");
const PINNED_TARGET = {
  host: "198.51.100.10",
  knownHosts: "198.51.100.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKeyForBitbucket062",
};

type Node = Record<string, unknown>;

function parsedDoc(content: string): Node {
  const doc = parseDocument(content);
  expect(doc.errors).toEqual([]);
  expect(doc.warnings).toEqual([]);
  return doc.toJS() as Node;
}

function collectScripts(doc: Node): Array<{ label: string; script: string }> {
  const out: Array<{ label: string; script: string }> = [];
  const pipelines = doc.pipelines as {
    branches: Record<string, Array<{ stage: { steps: Array<{ step: Node }> } }>>;
    custom: { rollback: Array<{ step?: Node }> };
  };
  for (const [branch, entries] of Object.entries(pipelines.branches)) {
    for (const entry of entries) {
      for (const item of entry.stage.steps) {
        const lines = item.step.script as string[];
        out.push({ label: `branch:${branch}:${String(item.step.name)}`, script: lines.join("\n") });
      }
    }
  }
  for (const entry of pipelines.custom.rollback) {
    if (entry.step !== undefined) {
      const lines = entry.step.script as string[];
      out.push({ label: `custom:rollback:${String(entry.step.name)}`, script: lines.join("\n") });
    }
  }
  return out;
}

function bitbucketPlan(
  registry: "bitbucket-packages" | "ghcr" | "docker-hub",
  registryHost?: string,
) {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    cicd: {
      provider: "bitbucket-pipelines",
      registry,
      ...(registryHost !== undefined ? { registryHost } : {}),
      branch: "main",
    },
  });
}

describe("Bitbucket Cloud Pipelines renderer (Feature 062)", () => {
  it("computes the exact same image names as bitbucketContainerImage across all registries", () => {
    const ctx = testContext();
    expect(bitbucketImageBase(bitbucketPlan("bitbucket-packages"), ctx)).toBe(
      "crg.apkg.io/acme/shop",
    );
    expect(bitbucketImageBase(bitbucketPlan("ghcr", "ghcr.io/acme"), ctx)).toBe(
      "ghcr.io/acme/shop",
    );
    expect(bitbucketImageBase(bitbucketPlan("docker-hub", "docker.io/acme"), ctx)).toBe(
      "docker.io/acme/shop",
    );
  });

  it("uses digest-pinned IMAGES.dockerCli, stage-level opscrew-<env> deployment, wget health check, no shared docker cache, and pinned host/known_hosts", () => {
    const plan = bitbucketPlan("bitbucket-packages");
    expect(bitbucketEnvironmentName(plan)).toBe("opscrew-production");
    expect(plan.cicd.workflowPath).toBe("bitbucket-pipelines.yml");

    const [file] = renderWorkflowFiles(plan, { ...testContext(), pinnedTarget: PINNED_TARGET });
    expect(file.path).toBe("bitbucket-pipelines.yml");
    const doc = parsedDoc(file.content);

    // Pinned Docker CLI image (never unpinned docker:27-cli).
    expect(doc.image).toBe(IMAGES.dockerCli.ref);

    // Build and deploy live in one `stage:` with `deployment: opscrew-production` so Build reads
    // deployment variables (`OPSCREW_BUILD_ENV`, `OPSCREW_REGISTRY_*`) and Bitbucket serializes runs.
    const branchEntries = (doc.pipelines as Node).branches as Record<
      string,
      Array<{ stage: Node }>
    >;
    const stage = branchEntries.main?.[0]?.stage;
    expect(stage?.deployment).toBe("opscrew-production");
    const steps = stage?.steps as Array<{ step: Node }>;
    expect(steps).toHaveLength(2);
    // No shared `caches: [docker]` on build step.
    expect(steps[0]?.step.caches).toBeUndefined();
    // Uses wget (in Alpine docker-cli image), never curl.
    expect(file.content).toContain("wget -qO /dev/null");
    expect(file.content).not.toContain("curl -fsS");
    // Host and known_hosts are pinned inline and NEVER read from OPSCREW_HOST / OPSCREW_KNOWN_HOSTS.
    expect(file.content).toContain("DEPLOY_HOST='198.51.100.10'");
    expect(file.content).toContain(PINNED_TARGET.knownHosts);
    expect(file.content).not.toContain("$OPSCREW_HOST");
    expect(file.content).not.toContain("${OPSCREW_HOST");
    expect(file.content).not.toContain("$OPSCREW_KNOWN_HOSTS");
    expect(file.content).not.toContain("${OPSCREW_KNOWN_HOSTS");
    expect(deploySecretNamesFor(plan)).not.toContain("OPSCREW_REGISTRY_USER");
  });

  it("stops the build on a runner without the server's CPU, before anything else", () => {
    const { content } = renderBitbucketPipeline(bitbucketPlan("bitbucket-packages"), testContext());
    const [build, ...others] = collectScripts(parsedDoc(content));
    const [first, check] = build?.script.split("\n") ?? [];
    expect(first).toBe("set -eu");
    expect(check).toContain("The server is x86-64 and this runner is not");
    expect(others.some((s) => s.script.includes("uname -m"))).toBe(false);
    if (SH_BIN === undefined) return;
    for (const [machine, status] of [
      ["x86_64", 0],
      ["aarch64", 1],
    ] as const) {
      const run = spawnSync(SH_BIN, ["-c", `uname() { echo ${machine}; }\n${check}`]);
      expect(run.status, machine).toBe(status);
    }
  });

  it("fails closed when target host and known_hosts are unpinned and ignores runtime OPSCREW_HOST when pinned", () => {
    const plan = bitbucketPlan("ghcr", "ghcr.io/acme");
    const unpinned = renderBitbucketPipeline(plan, testContext());
    expect(unpinned.content).toContain("not pinned in this pipeline file yet");
    expect(unpinned.content).not.toContain("${OPSCREW_HOST");

    const pinned = renderBitbucketPipeline(plan, { ...testContext(), pinnedTarget: PINNED_TARGET });
    const scripts = collectScripts(parsedDoc(pinned.content));
    const deploy = scripts.find((s) => s.label.includes("Deploy"));
    expect(deploy?.script).toContain("DEPLOY_HOST='198.51.100.10'");
    // Even if a runtime variable sets OPSCREW_HOST=evil.example.com, the rendered deploy SSH
    // preamble resolves DEPLOY_HOST to the pinned IP and writes the pinned known_hosts entry.
    const deployScript = deploy?.script ?? "";
    expect(deployScript).not.toContain("OPSCREW_HOST");
    expect(deployScript).not.toContain("OPSCREW_KNOWN_HOSTS");
    if (SH_BIN !== undefined) {
      const lines = deployScript.split("\n");
      const hostIdx = lines.findIndex((l) => l.startsWith("DEPLOY_HOST="));
      expect(hostIdx).toBeGreaterThan(0);
      // Skip `. ./.opscrew-image.env` line so the real SSH preamble runs standalone in sh.
      const preamble = lines
        .slice(0, hostIdx + 1)
        .filter((l) => !l.includes(".opscrew-image.env"))
        .join("\n");
      const probe = `${preamble}\nprintf '%s|%s' "$DEPLOY_HOST" "$(cat "$OPSCREW_SSH_DIR/known_hosts")"`;
      const res = spawnSync(SH_BIN, ["-c", probe], {
        encoding: "utf8",
        env: {
          ...process.env,
          OPSCREW_HOST: "evil.example.com",
          OPSCREW_KNOWN_HOSTS: "evil.example.com ssh-ed25519 AAAA",
          OPSCREW_SSH_PRIVATE_KEY: "dummy-key",
        },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toBe(`${PINNED_TARGET.host}|${PINNED_TARGET.knownHosts}`);
    }
  });

  it.each([
    ["bitbucket-packages", undefined],
    ["ghcr", "ghcr.io/acme"],
    ["docker-hub", "docker.io/acme"],
  ] as const)(
    "matches snapshot and passes sh -n for %s registry variant",
    (registry, registryHost) => {
      const plan = bitbucketPlan(registry, registryHost);
      const file = renderBitbucketPipeline(plan, { ...testContext(), pinnedTarget: PINNED_TARGET });
      const doc = parsedDoc(file.content);

      // Snapshot every rendered variant's structure and shell scripts.
      expect(file.content).toMatchSnapshot();

      // Syntax-check every rendered POSIX shell script with `sh -n` when sh is available.
      if (SH_BIN !== undefined) {
        for (const { label, script } of collectScripts(doc)) {
          const check = spawnSync(SH_BIN, ["-n"], { input: script, encoding: "utf8" });
          expect(check.status, `sh -n failed for ${registry} ${label}: ${check.stderr}`).toBe(0);
        }
      }
    },
  );
});
