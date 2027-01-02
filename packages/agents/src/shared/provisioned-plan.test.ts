import { type DeployPlan, serializeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownPlan, provisioned, testPlan } from "../testing";
import {
  appliedWebPorts,
  onlyRecordsDiffer,
  provisionedPlanSha256,
  withAppliedWebPorts,
} from "./provisioned-plan";

const site = testPlan({ deployed: true, domain: "shop.example.com" });
const direct: DeployPlan = { ...site, dns: { ...site.dns, proxied: false } };

/** `plan` recorded as an OpsCrew without `deployment.webPortsOpenTo` provisioned `of`. */
function hashed(plan: DeployPlan, of = plan): DeployPlan {
  const provisionedBy = "0.2.17";
  const provisionedPlanSha = provisionedPlanSha256(of, provisionedBy);
  const deployment = { provisionedBy, provisionedPlanSha256: provisionedPlanSha };
  return { ...plan, deployment: { ...plan.deployment, ...deployment } };
}

describe("whom the last apply opened the web ports to (108)", () => {
  it("is recorded from the plan, only for a server OpsCrew created", () => {
    expect(withAppliedWebPorts(site.deployment, site).webPortsOpenTo).toBe("cloudflare");
    expect(withAppliedWebPorts(site.deployment, direct).webPortsOpenTo).toBe("any");
    // A server of the user's drops the record a cloud server left.
    expect(withAppliedWebPorts(provisioned(site).deployment, ownPlan())).not.toHaveProperty(
      "webPortsOpenTo",
    );
  });

  it("is the record, else what the plan asks while it is still the one provisioned, else unknown", () => {
    expect(appliedWebPorts(provisioned(direct, "cloudflare"))).toBe("cloudflare");
    expect(appliedWebPorts(hashed(site))).toBe("cloudflare");
    expect(appliedWebPorts(hashed(direct, site))).toBeUndefined();
    expect(appliedWebPorts(site)).toBeUndefined();
    expect(appliedWebPorts(hashed(ownPlan()))).toBeUndefined();
  });

  it("doesn't change the hash of the provisioned plan", () => {
    expect(provisionedPlanSha256(provisioned(site), "0.2.17")).toBe(
      provisionedPlanSha256(site, "0.2.17"),
    );
    const withGameRuntime: DeployPlan = {
      ...site,
      deployment: { ...site.deployment, gameRuntime: "linuxgsm" },
    };
    expect(provisionedPlanSha256(withGameRuntime, "0.2.18")).toBe(
      provisionedPlanSha256(site, "0.2.18"),
    );
    // Feature 123: the id that the server's own run records.
    const signedReleases = {
      id: "abcdefgh12345678",
      repository: "ssh://git@github.com/acme/shop.git",
      knownHosts: ["github.com ssh-ed25519 AAAA"],
    };
    const signed: DeployPlan = { ...site, deployment: { ...site.deployment, signedReleases } };
    expect(provisionedPlanSha256(signed, "0.2.19")).toBe(provisionedPlanSha256(site, "0.2.19"));
  });

  it("is a change to propose only when the committed plan doesn't say the same", () => {
    const text = (plan: DeployPlan) => serializeArtifact("plan", plan);
    expect(onlyRecordsDiffer(text(hashed(site)), text(provisioned(hashed(site))))).toBe(true);
    expect(onlyRecordsDiffer(text(site), text(provisioned(site)))).toBe(false);
    expect(onlyRecordsDiffer(text(provisioned(site, "any")), text(provisioned(site)))).toBe(false);
    expect(onlyRecordsDiffer(text(site), text(direct))).toBe(false);
  });
});
