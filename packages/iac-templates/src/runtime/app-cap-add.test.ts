import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target/stack";
import { renderCompose, renderServerCompose } from "./index";

type Services = Record<string, Record<string, unknown>>;

const LINUXGSM = ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"];

/** `plan` with `app.capAdd`. */
function withCapAdd(plan: DeployPlan, capAdd: readonly string[] = LINUXGSM): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, app: { ...plan.app, capAdd } });
}

const services = (content: string) => (parse(content) as { services: Services }).services;

describe("app.capAdd in the app's Compose service", () => {
  it("adds the capabilities back to app alone, keeping cap_drop: [ALL] and no-new-privileges", () => {
    const base = testPlan();
    const doc = services(renderCompose(withCapAdd(base)).content);
    expect(doc.app?.cap_drop).toEqual(["ALL"]);
    expect(doc.app?.security_opt).toEqual(["no-new-privileges:true"]);
    expect(doc.app?.cap_add).toEqual(LINUXGSM);
    for (const [name, service] of Object.entries(doc)) {
      if (name !== "app") expect(service.cap_add, name).toBeUndefined();
    }
    expect(services(renderCompose(base).content).app?.cap_add).toBeUndefined();
  });

  it("adds them to the app's copies on other servers too", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const key = (n: number) => `${String(n).repeat(42)}A=`;
    const server = {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      backups: false,
    };
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2"], capAdd: ["CHOWN"] },
      servers: [{ name: "web-2", target: server }],
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: "app", address: "10.200.4.1", port: 51820, publicKey: key(1) },
          { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: key(2) },
        ],
      },
    });
    const copy = services(renderServerCompose(plan, "web-2").content).app;
    expect(copy?.cap_drop).toEqual(["ALL"]);
    expect(copy?.cap_add).toEqual(["CHOWN"]);
  });

  it("adds them to the app in a Portainer stack", () => {
    const ctx = testContext({ acmeEmail: "ops@example.com" });
    const base = portainerTestPlan();
    const app = services(renderPortainerStack(withCapAdd(base, ["SETUID"]), ctx).content).app;
    expect(app?.cap_drop).toEqual(["ALL"]);
    expect(app?.cap_add).toEqual(["SETUID"]);
    expect(services(renderPortainerStack(base, ctx).content).app?.cap_add).toBeUndefined();
  });
});
