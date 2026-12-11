import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMPANION_CAP_ALLOWLIST,
  DeclaredAppSchema,
  DeployPlanSchema,
  readArtifact,
} from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

async function basePlan() {
  return readArtifact("plan", PLAN_FIXTURE);
}

/** The issue messages at `field` when `plan` is parsed. */
function issuesAt(plan: unknown, field: string): string[] {
  const parsed = DeployPlanSchema.safeParse(plan);
  return (parsed.error?.issues ?? [])
    .filter((issue) => issue.path.join(".") === field)
    .map((issue) => issue.message);
}

describe("app.capAdd: Linux capabilities added back to the app's container", () => {
  it("accepts the companions' allowlist on a server target and stays absent by default", async () => {
    const base = await basePlan();
    expect(base.app.capAdd).toBeUndefined();
    const linuxGsm = ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"];
    const parsed = DeployPlanSchema.parse({ ...base, app: { ...base.app, capAdd: linuxGsm } });
    expect(parsed.app.capAdd).toEqual(linuxGsm);
    const all = DeployPlanSchema.safeParse({
      ...base,
      app: { ...base.app, capAdd: [...COMPANION_CAP_ALLOWLIST] },
    });
    expect(all.error?.issues ?? []).toEqual([]);
    const own = DeployPlanSchema.safeParse({
      ...base,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      app: { ...base.app, capAdd: ["CHOWN"] },
    });
    expect(own.error?.issues ?? []).toEqual([]);
  });

  it("refuses a capability outside the allowlist, a duplicate, and an empty list", async () => {
    const base = await basePlan();
    for (const cap of ["SYS_ADMIN", "NET_ADMIN", "ALL", "SYS_PTRACE"]) {
      const parsed = DeployPlanSchema.safeParse({
        ...base,
        app: { ...base.app, capAdd: ["CHOWN", cap] },
      });
      expect(parsed.success, cap).toBe(false);
      expect(parsed.error?.issues[0]?.path.join("."), cap).toBe("app.capAdd.1");
    }
    expect(
      issuesAt({ ...base, app: { ...base.app, capAdd: ["CHOWN", "CHOWN"] } }, "app.capAdd.1"),
    ).toEqual(['duplicate capability "CHOWN"; list each capability once']);
    expect(issuesAt({ ...base, app: { ...base.app, capAdd: [] } }, "app.capAdd")).toEqual([
      "must list at least one capability, or omit capAdd",
    ]);
  });

  it("refuses it where the app is no Compose service: serverless, hosting and managed clouds", async () => {
    const base = await basePlan();
    const capAdd = { app: { ...base.app, env: [], capAdd: ["CHOWN"] } };
    const targets = [
      {
        label: "cloudflare-workers",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "cloudflare-workers",
            mode: "workers-assets",
            worker: "my-game",
            render: "static",
            notFound: "none",
            site: {
              tool: "node",
              packageManager: "pnpm",
              nodeVersion: "24",
              command: "pnpm run build",
              outputDir: "dist",
            },
          },
        },
        message: /Cloudflare.*runs no container/,
      },
      {
        label: "hosting",
        plan: {
          ...base,
          services: [],
          externalServices: [],
          security: { httpAllowedFrom: "any" },
          target: {
            provider: "hosting",
            panel: "cpanel",
            app: "php",
            webRoot: "public",
            php: { version: "8.3", via: "handler" },
          },
        },
        message: /hosting account runs no container/,
      },
      {
        label: "gcp",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "gcp",
            mode: "gcp-managed",
            region: "us-central1",
            preset: "lean",
            compute: "cloud-run",
            components: {
              compute: {
                service: "cloud-run",
                why: "Scale-to-zero Cloud Run v2.",
                alternatives: [],
                monthlyCostUsd: 5,
                config: { minInstances: 0, maxInstances: 4 },
              },
              network: {
                service: "direct-vpc-egress",
                why: "Direct VPC Egress.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { cloudNat: false },
              },
            },
          },
        },
        message: /managed cloud target/,
      },
    ];
    for (const { label, plan, message } of targets) {
      const baseline = DeployPlanSchema.safeParse({ ...plan, app: { ...base.app, env: [] } });
      expect(baseline.error?.issues ?? [], `${label} baseline`).toEqual([]);
      const messages = issuesAt({ ...plan, ...capAdd }, "app.capAdd");
      expect(messages, label).toHaveLength(1);
      expect(messages[0], label).toMatch(message);
      expect(messages[0], label).toContain("remove app.capAdd");
    }
  });
});

describe("app.capAdd in opscrew/declared.yaml", () => {
  it("is accepted there from the same allowlist (#301)", () => {
    const parsed = DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { capAdd: ["CHOWN"] } });
    expect(parsed.data?.app?.capAdd).toEqual(["CHOWN"]);
    const refused = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      app: { capAdd: ["SYS_ADMIN"] },
    });
    expect(refused.error?.issues.map((issue) => issue.path.join("."))).toEqual(["app.capAdd.0"]);
  });
});
