import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownPlan, testPlan } from "../testing";
import { probeExpectedPorts, probeOwnServerPorts } from "./probes";

function processOnlyPlan(base: DeployPlan): DeployPlan {
  const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
  return {
    ...base,
    app: { ...appRest, healthCheck: { kind: "process" } },
    dns: { provider: "none", proxied: false, www: false },
  };
}

describe("secure port probes for process-only vs web targets (#366)", () => {
  it("probeOwnServerPorts skips TCP 80/443 and IPv6 web probes for process-only targets while keeping SSH", async () => {
    const probed: number[] = [];
    const plan = processOnlyPlan(ownPlan({ domain: undefined }));
    const checks = await probeOwnServerPorts("203.0.113.10", plan, {
      sshPort: 2222,
      ipv6: "2001:db8::1",
      connect: async (_host, port) => {
        probed.push(port);
        return port === 2222;
      },
    });
    expect(probed).toEqual([2222]);
    expect(checks.map((c) => c.id)).toEqual(["ssh-port-open"]);
    expect(checks[0]).toMatchObject({ status: "pass" });
  });

  it("probeOwnServerPorts still probes 80 and 443 for web targets (positive control)", async () => {
    const probed: number[] = [];
    const plan = ownPlan({ domain: "shop.example.com", proxied: false });
    const checks = await probeOwnServerPorts("203.0.113.10", plan, {
      sshPort: 22,
      connect: async (_host, port) => {
        probed.push(port);
        return port === 22;
      },
    });
    expect(probed).toEqual([22, 80, 443]);
    expect(checks.map((c) => c.id)).toEqual(["ssh-port-open", "port-80-open", "port-443-open"]);
    expect(checks.filter((c) => c.status === "fail").map((c) => c.id)).toEqual([
      "port-80-open",
      "port-443-open",
    ]);
  });

  it("probeExpectedPorts skips TCP 80/443 for process-only cloud targets while keeping SSH", async () => {
    const probed: number[] = [];
    const plan = processOnlyPlan(testPlan({ domain: undefined, httpAllowedFrom: "any" }));
    const checks = await probeExpectedPorts("203.0.113.10", plan, {
      connect: async (_host, port) => {
        probed.push(port);
        return port === 22;
      },
    });
    expect(probed).toEqual([22]);
    expect(checks.map((c) => c.id)).toEqual(["port-22-open"]);
    expect(checks[0]).toMatchObject({ status: "pass" });
  });

  it("probeExpectedPorts still probes 80 and 443 for web cloud targets (positive control)", async () => {
    const probed: number[] = [];
    const plan = testPlan({ domain: "shop.example.com", httpAllowedFrom: "any" });
    const checks = await probeExpectedPorts("203.0.113.10", plan, {
      connect: async (_host, port) => {
        probed.push(port);
        return port === 22;
      },
    });
    expect(probed).toEqual([22, 80, 443]);
    expect(checks.map((c) => c.id)).toEqual(["port-22-open", "port-80-open", "port-443-open"]);
    expect(checks.filter((c) => c.status === "fail").map((c) => c.id)).toEqual([
      "port-80-open",
      "port-443-open",
    ]);
  });

  it("probeExpectedPorts holds the web ports of an app without a website to Cloudflare with target.sharedWeb (108)", async () => {
    const base = processOnlyPlan(testPlan({ domain: undefined, httpAllowedFrom: "any" }));
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      target: { ...base.target, sharedWeb: "cloudflare" },
    });
    const probe = (open: readonly number[]) =>
      probeExpectedPorts("203.0.113.10", plan, {
        connect: async (_host, port) => open.includes(port),
      });
    const closed = await probe([22]);
    expect(closed.map((c) => [c.id, c.status])).toEqual([
      ["port-22-open", "pass"],
      ["port-80-cloudflare-only", "pass"],
      ["port-443-cloudflare-only", "pass"],
    ]);
    // A server that still has the old rules lets this machine in.
    const old = await probe([22, 80, 443]);
    expect(old.filter((c) => c.status === "warn").map((c) => c.id)).toEqual([
      "port-80-cloudflare-only",
      "port-443-cloudflare-only",
    ]);
  });
});
