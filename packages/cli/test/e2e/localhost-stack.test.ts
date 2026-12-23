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
      services: [
        {
          kind: "mysql",
          name: "mysql",
          version: "8.4",
          licence: "GPL-2.0-only",
          reason: "test",
          memoryMb: 512,
        },
      ],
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
    const baseTmp = process.env.OPSCREW_TEST_TMP || tmpdir();
    await mkdir(baseTmp, { recursive: true });
    const root = await mkdtemp(path.join(baseTmp, "opscrew-localhost-stack-"));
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
      const server = serverStack(onServer(localPlan), "0.2.15");
      const local = await localStack(root, localPlan, { hostname });
      const comparison = compareStacks(server, local, hostname);
      expect(comparison.unlisted, comparisonText(comparison)).toEqual([]);

      expect(
        [...comparison.listed.values()].flat().filter((d) => d.line.includes("start_period")),
      ).toEqual(
        [
          { side: "server", seconds: 60 },
          { side: "local", seconds: 180 },
        ].map(({ side, seconds }) => ({
          file: "opscrew/runtime/compose.yaml",
          side,
          line: `services.mysql.healthcheck.start_period = ${seconds}s`,
        })),
      );

      // An extra unrelated closing brace on the local site must still be flagged as unlisted.
      const siteFile = [...local.keys()].find((k) => k.endsWith(".caddy"));
      expect(siteFile).toBeDefined();
      if (siteFile !== undefined) {
        const mutated = new Map(local);
        mutated.set(siteFile, `${local.get(siteFile) ?? ""}\n}\n`);
        const extra = compareStacks(server, mutated, hostname);
        expect(extra.unlisted).toEqual([{ file: siteFile, side: "local", line: "}" }]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
