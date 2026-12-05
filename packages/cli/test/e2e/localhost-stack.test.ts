import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  renderCompose,
  renderEdgeSite,
  renderRuntimeFiles,
  runtimeDir,
  snapshotScript,
} from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  compareStacks,
  comparisonText,
  localStack,
  onServer,
  serverStack,
} from "./localhost-stack";

describe("localhost-stack FR-1504 parity comparison", () => {
  it("accounts for the local HTTP-to-HTTPS redirect block's closing brace alongside multi-line reverse_proxy", async () => {
    const localPlan = DeployPlanSchema.parse({
      schemaVersion: 1,
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
      app: { name: "demo", port: 3000, healthPath: "/health", env: [] },
      target: {
        provider: "localhost",
        mode: "local-compose",
        arch: "amd64",
        image: "local-build",
        ports: { http: 8080, https: 8443 },
      },
      dns: { provider: "none", proxied: false, www: false },
      cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
      security: { wafCustomRules: false, httpAllowedFrom: "any" },
      services: [],
      externalServices: [],
      codeChanges: [],
      cost: {
        monthly: { amount: 0, currency: "EUR" },
        breakdown: [],
        pricesIncludeVat: false,
        source: "static",
        asOf: "2026-12-05T00:00:00.000Z",
      },
    });
    const hostname = "demo.localhost";
    const ctx = {
      github: { owner: "acme", repo: "app" },
      opscrewVersion: "0.2.15",
      deploySshPublicKey: "",
      localhost: { hostname },
    };
    const root = await mkdtemp(path.join(tmpdir(), "opscrew-localhost-stack-"));
    try {
      const snapshot = snapshotScript(localPlan);
      const rendered = [
        renderCompose(localPlan),
        ...renderRuntimeFiles(localPlan),
        ...(snapshot.length === 0
          ? []
          : [
              { path: `${runtimeDir(localPlan)}/snapshot.sh`, content: `${snapshot.join("\n")}\n` },
            ]),
        ...renderEdgeSite(localPlan, ctx),
      ];
      for (const file of rendered) {
        const dest = path.join(root, file.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, file.content, "utf8");
      }
      const comparison = compareStacks(
        serverStack(onServer(localPlan), "0.2.15"),
        await localStack(root, localPlan, { hostname }),
        hostname,
      );
      expect(comparison.unlisted, comparisonText(comparison)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
