// Feature 106 (T10606): the settings of `plan.tuning` for one container, in the Compose file.
import { type DeployPlan, DeployPlanSchema, type TuningEntry } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { renderCompose } from "./index";

type Services = Record<string, Record<string, unknown>>;

const services = (plan: DeployPlan) =>
  (parse(renderCompose(plan).content) as { services: Services }).services;

const withTuning = (plan: DeployPlan, tuning: TuningEntry[]) =>
  DeployPlanSchema.parse({ ...plan, tuning });

describe("a container's tuning", () => {
  const base = testPlan();

  it("changes nothing for the settings of the server, which are no container's", () => {
    const plan = withTuning(base, [{ setting: "vm.swappiness", value: 10 }]);
    expect(renderCompose(plan)).toEqual(renderCompose(base));
  });

  it("sets the kernel settings and open files of that container alone", () => {
    const [service] = base.services;
    if (service === undefined) throw new Error("the fixture has no service");
    const doc = services(
      withTuning(base, [
        { setting: "net.core.somaxconn", value: 8192, service: "app" },
        { setting: "open-files", value: 65_536, service: service.name },
      ]),
    );
    expect(doc.app?.sysctls).toEqual({ "net.core.somaxconn": "8192" });
    expect(doc.app?.ulimits).toBeUndefined();
    expect(doc[service.name]?.ulimits).toEqual({ nofile: { soft: 65_536, hard: 1_048_576 } });
    expect(doc[service.name]?.sysctls).toBeUndefined();
  });

  it("keeps the ports the app listens on out of a wider range of outgoing ports", () => {
    const plan = withTuning(
      DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, strategy: "recreate" },
        app: {
          ...base.app,
          publicPorts: [
            { port: 27_015, protocol: "udp", purpose: "game" },
            { port: 2456, protocol: "udp", purpose: "query" },
          ],
        },
      }),
      [{ setting: "net.ipv4.ip_local_port_range", value: "10000 64999", service: "app" }],
    );
    expect(services(plan).app?.sysctls).toEqual({
      "net.ipv4.ip_local_port_range": "10000 64999",
      "net.ipv4.ip_local_reserved_ports": "27015",
    });
  });
});
