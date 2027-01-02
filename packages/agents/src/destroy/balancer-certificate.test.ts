import { CLOUD_PROVIDER_DECLARATIONS, type LoadBalancerApi } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createProject, createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  approveBalancerCertificateRemoval,
  planBalancerCertificateRemoval,
  removeBalancerCertificate,
} from "./balancer-certificate";
import { recordTeardown } from "./common";

const RECORDED = {
  id: "77",
  stage: "active" as const,
  certificateId: "4711",
  certificateName: "shop-prod-lb-origin",
  certificateSha256: "c".repeat(64),
};

function planOf(provider: string, loadBalancer: object | undefined = RECORDED): DeployPlan {
  const plan = testPlan({ deployed: true });
  const { location, serverType } = cloudProvider(provider).samples;
  return {
    ...plan,
    target: { ...plan.target, provider, location, serverType },
    deployment: { ...plan.deployment, ...(loadBalancer === undefined ? {} : { loadBalancer }) },
  } as DeployPlan;
}

async function setup(deleteCertificate: LoadBalancerApi["deleteCertificate"], approve = true) {
  const project = await createProject(testPlan({ deployed: true }));
  const handler = new ScriptedApprovalHandler(() => approve);
  const deps = await createTestPhaseDeps({ root: project.root, approvalHandler: handler });
  const health: LoadBalancerApi["health"] = async () => {
    throw new Error("the health is not read");
  };
  return { deps, handler, loadBalancers: { health, deleteCertificate } as LoadBalancerApi };
}

/** Every provider OpsCrew uploads a certificate to. */
const PROVIDERS = CLOUD_PROVIDER_DECLARATIONS.flatMap(({ id, loadBalancer }) =>
  loadBalancer === undefined || loadBalancer.certificate === "state" ? [] : [id],
);

describe.skipIf(!findExecutable("git"))("destroy and the load balancer's certificate (126)", () => {
  it.each(PROVIDERS)("deletes the one OpsCrew uploaded at %s, by its recorded id", async (id) => {
    const asked: string[] = [];
    const s = await setup(async (one) => {
      asked.push(one);
      return true;
    });
    const removal = planBalancerCertificateRemoval(s.deps, planOf(id), s);
    expect(removal?.text).toContain(`"shop-prod-lb-origin" (id 4711)`);
    expect(removal?.text).toContain(cloudProvider(id).displayName);
    const approval = await approveBalancerCertificateRemoval(s.deps, removal, "opscrew destroy");
    expect(asked).toEqual([]);
    expect(s.handler.requests).toMatchObject([
      {
        kind: "iac-apply",
        allowDestroy: true,
        confirmPhrase: "shop",
        planHash: approval?.planHash,
        details: expect.stringContaining("(id 4711)"),
      },
    ]);
    expect(await removeBalancerCertificate(s.deps, removal)).toEqual([]);
    expect(asked).toEqual(["4711"]);
    expect(s.deps.audit.entries.map(({ action }) => action)).toContain(
      "delete load balancer origin certificate",
    );
  });

  it("counts one that is gone already as done", async () => {
    const s = await setup(async () => false);
    const removal = planBalancerCertificateRemoval(s.deps, planOf("hetzner"), s);
    await approveBalancerCertificateRemoval(s.deps, removal, "opscrew destroy");
    expect(await removeBalancerCertificate(s.deps, removal)).toEqual([]);
  });

  it("names what to delete by hand when the provider refuses", async () => {
    const s = await setup(async () => {
      throw new Error("HTTP 409: in use");
    });
    const removal = planBalancerCertificateRemoval(s.deps, planOf("ovhcloud"), s);
    await approveBalancerCertificateRemoval(s.deps, removal, "opscrew destroy");
    const [left] = await removeBalancerCertificate(s.deps, removal);
    expect(left).toContain("HTTP 409: in use");
    expect(left).toContain(`"shop-prod-lb-origin" (id 4711)`);
    expect(left).toContain("its private key");
  });

  it("deletes nothing before its approval, nor after a refusal", async () => {
    const asked: string[] = [];
    const s = await setup(async (one) => asked.push(one) > 0, false);
    const removal = planBalancerCertificateRemoval(s.deps, planOf("hetzner"), s);
    await expect(removeBalancerCertificate(s.deps, removal)).rejects.toThrow();
    await expect(
      approveBalancerCertificateRemoval(s.deps, removal, "opscrew destroy"),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(asked).toEqual([]);
  });

  it("never looks for one by its name alone: it is named instead", async () => {
    const asked: string[] = [];
    const s = await setup(async (one) => asked.push(one) > 0);
    const { certificateId: _id, ...unnamed } = RECORDED;
    const removal = planBalancerCertificateRemoval(s.deps, planOf("hetzner", unnamed), s);
    await approveBalancerCertificateRemoval(s.deps, removal, "opscrew destroy");
    const left = await removeBalancerCertificate(s.deps, removal);
    expect(left.join()).toContain(`"shop-prod-lb-origin"`);
    expect([asked, s.handler.requests]).toEqual([[], []]);
  });

  it("is nothing for an app without one", async () => {
    const s = await setup(async () => true);
    const plan = testPlan({ deployed: true });
    expect(planBalancerCertificateRemoval(s.deps, plan, s)).toBeUndefined();
    expect(await removeBalancerCertificate(s.deps, undefined)).toEqual([]);
  });

  it("takes the load balancer out of the plan file", async () => {
    const s = await setup(async () => true);
    await recordTeardown(s.deps, planOf("hetzner"), [], { summary: "gone", forgetAddress: true });
    const { deployment } = await readArtifact("plan", s.deps.paths.files.plan);
    expect(deployment.loadBalancer).toBeUndefined();
    expect(deployment.destroyedAt).toBeDefined();
  });
});
