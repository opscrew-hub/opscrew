/**
 * Feature 126 (T12604, D6, D7): a canary rollout behind a provider's load balancer, at every provider
 * that has one. `canary-front.docker.test.ts` runs the same files and scripts in containers.
 */
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { LB_PROVIDERS, providerPlan } from "../__fixtures__/balancer";
import { testContext } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { loadBalancerPrivateBind } from "../load-balancer";
import { IMAGES } from "../pins";
import {
  copyServerPrepullCommands,
  copyServerSwitchCommands,
  switchCommands,
} from "../workflow/switch";
import { CANARY_FRONT_LABEL, CANARY_FRONT_SERVICE, canaryFrontCaddyfile } from "./canary-front";
import { balancerCheck } from "./health-gate";
import { renderCompose, renderEdgeSite, renderServerCompose } from "./index";

const CANARY = { extra: { canary: { enabled: true } } } as const;

interface Service {
  image?: string;
  ports?: string[];
  entrypoint?: string[];
  command?: string[];
  labels?: Record<string, string>;
}

/** The Compose services of each web server. */
function servers(plan: DeployPlan): [string, Record<string, Service>][] {
  const services = (content: string) =>
    (parseYaml(content) as { services: Record<string, Service> }).services;
  return [
    [APP_SERVER, services(renderCompose(plan).content)],
    ["web2", services(renderServerCompose(plan, "web2").content)],
  ];
}

/** Each web server's start script. */
const scripts = (plan: DeployPlan) => [
  switchCommands(plan, []).join("\n"),
  copyServerSwitchCommands(plan, "web2").join("\n"),
];

describe.each(LB_PROVIDERS.map(({ id }) => id))(
  "a canary behind %s's load balancer (126)",
  (id) => {
    const active = (o: Parameters<typeof providerPlan>[1] = {}) =>
      providerPlan(id, { stage: "active", ...o });

    it("gives the balancer's port to a proxy that sets the cookie, on every web server", () => {
      const plan = active(CANARY);
      const before = servers(active());
      for (const [at, [server, services]] of servers(plan).entries()) {
        const bind = loadBalancerPrivateBind(plan, server);
        const port = `${bind?.bindAddress}:${APP_COPY_PROXY_PORT}:80`;
        expect(before[at]?.[1]?.[APP_KAMAL_PROXY_SERVICE]?.ports).toContain(port);
        expect(services[APP_KAMAL_PROXY_SERVICE]?.ports ?? []).not.toContain(port);
        const front = services[CANARY_FRONT_SERVICE];
        expect(front).toMatchObject({ image: IMAGES.caddy.ref, ports: [port] });
        expect(front?.labels?.[CANARY_FRONT_LABEL]).toMatch(/^[0-9a-f]{64}$/);
        expect(front?.command?.at(-1)).toContain(canaryFrontCaddyfile());
      }
    });

    it("takes each server out of the load before it changes what answers there, and back after", () => {
      const traffic = balancerCheck(active()) === "traffic";
      for (const script of scripts(active(CANARY))) {
        const leave = script.indexOf("--target 127.0.0.1:1");
        const stop = script.indexOf('docker stop "$id"', leave);
        const proxy = script.indexOf(
          `docker compose up -d --no-deps ${APP_KAMAL_PROXY_SERVICE}`,
          leave,
        );
        const front = script.indexOf(`docker compose up -d --no-deps ${CANARY_FRONT_SERVICE}`);
        const back = script.indexOf("until front_serves");
        expect([leave, stop, proxy, front, back].every((at) => at > 0)).toBe(true);
        expect([leave, stop, proxy, front, back]).toEqual(
          [leave, stop, proxy, front, back].toSorted((a, b) => a - b),
        );
        // #671: from before it leaves, a lost connection can't stop it in between.
        const guard = script.lastIndexOf("mkfifo", leave);
        expect(script.slice(guard, leave)).toContain("exec > .start.said.1 2> .start.said.2");
        expect(script).toContain(
          traffic
            ? "deploy opscrew-balancer-check --target 127.0.0.1:1"
            : "deploy opscrew-leaving --target 127.0.0.1:1 --path-prefix /api/health ",
        );
      }
      expect(copyServerPrepullCommands(active(CANARY), "web2").at(-1)).toContain(
        CANARY_FRONT_SERVICE,
      );
    });

    it("renders nothing new for a plan that never had it", () => {
      for (const plan of [active(), providerPlan(id)]) {
        for (const [, services] of servers(plan)) {
          expect(Object.keys(services)).not.toContain(CANARY_FRONT_SERVICE);
        }
        expect(scripts(plan).join("\n")).not.toMatch(/canary-front|front_serves|opscrew-leaving/);
      }
    });

    it("takes it away again once canaries are off, also when the balancer goes", () => {
      const off = active({ canaryFront: true });
      expect(servers(off)).toEqual(servers(active()));
      const gone: DeployPlan = {
        ...off,
        scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
      };
      for (const script of [...scripts(off), ...scripts(gone)]) {
        expect(script).toContain(`service=${CANARY_FRONT_SERVICE}`);
        expect(script.indexOf('docker rm "$id"')).toBeLessThan(
          script.indexOf(`docker compose up -d --no-deps ${APP_KAMAL_PROXY_SERVICE}`),
        );
      }
      // Nobody asks an address that goes with the balancer.
      expect(scripts(gone).join("\n")).not.toContain("front_serves");
    });

    it("starts no canary before the cookie's proxy runs", () => {
      for (const script of scripts(active(CANARY))) {
        const check = script.indexOf(`docker compose ps -q ${CANARY_FRONT_SERVICE}`);
        expect(check).toBeGreaterThan(0);
        expect(check).toBeLessThan(script.indexOf("--profile canary up -d"));
      }
    });
  },
);

describe("the canary's proxy behind a load balancer (126)", () => {
  it("sets the cookie with the front server's own words", () => {
    const plan = providerPlan("hetzner", { stage: "active", ...CANARY });
    const lines = (text: string) =>
      text.split("\n").filter((line) => line.includes("no_rollout_cookie"));
    const edge = lines(renderEdgeSite(plan, testContext())[0]?.content ?? "");
    expect(edge).toHaveLength(2);
    expect(lines(canaryFrontCaddyfile())).toEqual(edge);
  });

  it("is checked with the app where the autoscaler's gate answers the balancer", () => {
    const own = LB_PROVIDERS.find(({ lb }) => lb.checkPort === "own");
    if (own === undefined) throw new Error("no such provider");
    const gate = (o: object) =>
      servers(providerPlan(own.id, { stage: "active", withAutoscale: true, ...o })).map(
        ([, services]) => services[APP_KAMAL_PROXY_SERVICE]?.entrypoint?.at(-1),
      );
    for (const text of gate(CANARY)) expect(text).toMatch(/PeerAddr => \W*canary-front\W/);
    for (const text of gate({})) expect(text).not.toContain("canary-front");
  });

  it("leaves no load when the autoscaler keeps no copy on", () => {
    const [app] = scripts(
      providerPlan("hetzner", { stage: "active", withAutoscale: true, ...CANARY }),
    );
    expect(app).toContain(
      "{ [ ! -f .controllers/active-copies ] || grep -q '[a-z0-9]' .controllers/active-copies; } && front_serves",
    );
  });
});
