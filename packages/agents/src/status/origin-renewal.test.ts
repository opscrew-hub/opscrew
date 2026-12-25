import { createPrivateKey } from "node:crypto";
import type { RemoteExec } from "@opscrew/contracts";
import { generateP256, localCaCertificate } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { originRenewalChecks, readOriginRenewal } from "./origin-renewal";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const DAY = 86_400_000;

function planWith(dns: Record<string, unknown>): DeployPlan {
  const base = testPlan({ domain: "app.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    dns: { ...base.dns, zone: "example.com", proxied: true, ...dns },
    security: { ...base.security, httpAllowedFrom: "edge" },
    deployment: { ...base.deployment, lastApplyAt: "2026-10-01T00:00:00.000Z" },
  });
}

/** A certificate of 90 days with `left` days to go. */
function certificate(left: number): string {
  const key = createPrivateKey(generateP256().privateKey);
  const now = new Date(NOW.getTime() - (90 - left) * DAY);
  return localCaCertificate(key, { commonName: "app.example.com", days: 90, now });
}

function shell(answer: string) {
  const commands: string[] = [];
  const remote: RemoteExec = {
    host: "server",
    async run(command) {
      commands.push(command);
      return { exitCode: 0, stdout: answer, stderr: "" };
    },
  };
  return { commands, remote: async () => remote };
}

describe("the renewal of the certificate a server gets by DNS-01 (#607)", () => {
  const read = async (answer: string, plan = planWith({ provider: "bunny" })) => {
    const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
    const { commands, remote } = shell(answer);
    return { found: await readOriginRenewal(deps, plan, remote), commands, deps };
  };

  it("says when it ends, read on the server and changing nothing there", async () => {
    const { found, commands, deps } = await read(`${certificate(60)}renewal=success\n`);
    expect(found).toMatchObject({ status: "pass" });
    expect(found?.line).toContain("expires 2027-02-23 (60 days left)");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("/srv/edge/tls/.dns01-shop/origin.pem");
    expect(commands[0]).toContain("opscrew-app-tls@shop.service");
    expect(commands[0]?.replaceAll("2>/dev/null", "")).not.toMatch(/sudo|certbot|rm |>\s*\//);
    expect(deps.audit.entries.at(-1)).toMatchObject({ kind: "remote-exec", decision: "allow" });
  });

  it("warns of a failed renewal long before the certificate ends, and says which token", async () => {
    const { found } = await read(`${certificate(60)}renewal=exit-code\n`);
    expect(found?.status).toBe("warn");
    expect(found?.problem).toContain("last renewal of the certificate failed");
    expect(found?.fix).toContain("OPSCREW_BUNNY_ACME_KEY");
    expect(found?.fix).toContain("journalctl -u opscrew-app-tls@shop.service");
  });

  it.each([
    [29, "pass"],
    [20, "warn"],
    [-1, "fail"],
  ])("with %i days left it is a %s", async (left, status) => {
    const { found } = await read(`${certificate(left)}renewal=success\n`);
    expect(found?.status).toBe(status);
  });

  it("warns when the server has none yet, as after 0.2.17, and when it can't be read", async () => {
    // The site of an app deployed before this renewal existed uses another certificate.
    const { found } = await read("missing\nrenewal=\n");
    expect(found).toMatchObject({ status: "warn" });
    expect(found?.problem).not.toContain("visitors get an error.");
    expect(found?.fix).toContain("opscrew provision");
    const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
    const plan = planWith({ provider: "bunny" });
    const [check] = await originRenewalChecks(deps, plan, async () => undefined, "");
    expect(check).toMatchObject({ id: "origin-certificate-renewal", status: "warn" });
  });

  it("asks the server nothing for an app without such a certificate", async () => {
    for (const plan of [
      planWith({ provider: "gcore" }),
      planWith({ provider: "none", edge: "bunny" }),
      planWith({ provider: "cloudflare" }),
      { ...planWith({ provider: "bunny" }), deployment: {} },
    ]) {
      const { found, commands } = await read("", plan);
      expect(found).toBeUndefined();
      expect(commands).toEqual([]);
    }
  });

  it("reads the previews' wildcard with OpsCrew Managed DNS", async () => {
    const base = testPlan();
    const previews = {
      ...base,
      dns: { ...base.dns, provider: "dnssrv", proxied: false, zone: "example.com" },
      environment: { name: "preview", previews: { domain: "previews.example.com" } },
      deployment: { ...base.deployment, lastApplyAt: "2026-10-01T00:00:00.000Z" },
    } as unknown as DeployPlan;
    const { found, commands } = await read(`${certificate(10)}renewal=success\n`, previews);
    expect(commands[0]).toContain("/srv/edge/tls/shop/origin.pem");
    expect(commands[0]).toContain("opscrew-dnssrv-tls@shop.service");
    expect(found?.fix).toContain("OPSCREW_DNSSRV_ACME_TOKEN");
  });
});
