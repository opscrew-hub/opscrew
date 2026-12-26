/**
 * The first provision's policy gate on a real OpenTofu plan of every Google Cloud compute (issue
 * #540): the files, `tofu init`/`plan` and the checks a first provision in a new project runs, so a
 * setting OpenTofu only knows after the apply is refused here as it would be there.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and OpenTofu (`OPSCREW_TOFU_BIN` or `tofu` on PATH), which
 * downloads Google's provider. It signs in with a made-up token: a plan without a state asks Google
 * Cloud nothing.
 */
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { selectEngine } from "@opscrew/iac-engine";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { blockingPolicyFailures } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { fakeManagedZone } from "../shared/__fixtures__/cloudflare-zone";
import { managedCloudProject } from "../testing/managed-cloud";
import { runGcpProvision } from "./index";

const RUN = process.env.OPSCREW_DOCKER_TESTS === "1";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();

const BESIDE: Pick<ProjectFacts, "workers" | "cronJobs"> = {
  workers: [
    {
      ...{ name: "mailer", command: "node m.js", source: "procfile", single: false },
      evidence: ["Procfile"],
    },
  ],
  cronJobs: [{ schedule: "0 3 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
};
const VARIANTS: readonly {
  name: string;
  kind: "postgres" | "mysql";
  setFlags: readonly string[];
  /** With a worker and a scheduled job. */
  beside?: true;
}[] = [
  { name: "cloud-run", kind: "postgres", setFlags: [] },
  {
    name: "cloud-run with a worker and a scheduled job",
    kind: "postgres",
    setFlags: [],
    beside: true,
  },
  {
    name: "cloud-run behind the load balancer, MySQL with a standby",
    kind: "mysql",
    setFlags: ["edge.service=global-alb-cloud-cdn", "database.regionalHa=true"],
  },
  { name: "compute-engine", kind: "postgres", setFlags: ["compute=compute-engine"] },
];

describe.skipIf(!RUN)("Google Cloud's first-provision policy gate on a real OpenTofu plan", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  for (const { name, kind, setFlags, beside } of VARIANTS) {
    it(`passes ${name} with no refusal and no value of the app in it`, async () => {
      const { deps, plan } = await managedCloudProject("gcp", {
        deployed: false,
        setFlags: [...setFlags, "pins.projectId=acme-dev-1234"],
        facts: {
          services: [
            { kind, evidence: ["DATABASE_URL"], variable: "DATABASE_URL" },
            { kind: "redis", evidence: ["REDIS_URL"], variable: "REDIS_URL" },
          ],
          ...(beside ? BESIDE : {}),
        },
        env: {
          ...process.env,
          GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic",
          TF_PLUGIN_CACHE_DIR:
            process.env.TF_PLUGIN_CACHE_DIR ?? path.join(TMP, "tofu-plugin-cache"),
        },
      });
      roots.push(deps.paths.root);
      const engine = await selectEngine("tofu", {
        runner: new NodeCommandRunner(),
        env: deps.env,
        redactor: deps.redactor,
      });
      const { policyResults, planSummary, applied } = await runGcpProvision(deps, {
        plan: { ...plan, dns: { ...plan.dns, provider: "cloudflare", domain: "shop.example.com" } },
        engine,
        githubRepo: "acme/shop",
        cloudflare: fakeManagedZone().managed,
        planOnly: true,
      });
      expect(applied).toBe(false);
      expect(blockingPolicyFailures([...policyResults])).toEqual([]);
      const planJson = JSON.stringify(planSummary.planJson);
      expect(planJson.includes('"google_cloud_run_v2_worker_pool"')).toBe(beside === true);
      expect(planJson.includes('"google_cloud_scheduler_job"')).toBe(beside === true);
      expect(planJson).toContain('google_secret_manager_secret.env[\\"DATABASE_URL\\"]');
      expect(planJson.includes('"google_sql_database_instance"')).toBe(true);
      expect(planJson.match(/"(?:password|root_password|secret_data)":"[^"]+"/g)).toBeNull();
    }, 300_000);
  }
});
