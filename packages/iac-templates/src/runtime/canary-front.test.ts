/**
 * Feature 126 (T12604, D6, D7): a canary rollout behind a provider's load balancer, at every provider
 * that has one. `canary-front.docker.test.ts` runs the same files and scripts in containers.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse as parseYaml } from "yaml";
import { LB_PROVIDERS, providerPlan } from "../__fixtures__/balancer";
import { testContext } from "../__fixtures__/plans";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { loadBalancerPrivateBind } from "../load-balancer";
import { IMAGES } from "../pins";
import { fakeBin, runSh, shWorks, write } from "../workflow/__fixtures__/sh";
import { balancerCountSeconds, canaryFrontLines } from "../workflow/canary-front";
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

describe.skipIf(!shWorks())("how a server leaves its load balancer and comes back (126)", () => {
  interface Fakes {
    /** Whether a front runs already, with other settings. */
    front?: boolean;
    /** Its port: `late` after it was made again, `never` not even then. */
    port?: "there" | "late" | "never";
    /** Whether the balancer's check gets its answer there. */
    serves?: boolean;
  }

  /** Runs the script's own lines with fakes, and what they ran, in order. */
  const run = (id: (typeof LB_PROVIDERS)[number]["id"], o: Fakes = {}) => {
    const plan = providerPlan(id, { stage: "active", ...CANARY });
    const work = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-front-"));
    onTestFinished(() => rmSync(work, { recursive: true, force: true }));
    const bind = loadBalancerPrivateBind(plan, "web2");
    const address = bind?.deterministic === false ? "10.110.0.3" : bind?.bindAddress;
    const made = `[ -f "$WORK/made" ]`;
    const published = { there: "true", late: made, never: "false" }[o.port ?? "there"];
    fakeBin(work, {
      docker: [
        "#!/bin/sh",
        'echo "docker $*" >> "$WORK/calls"',
        'case "$*" in',
        `  "ps -a -q"*) ${o.front === true ? "echo front-1" : ":"} ;;`,
        "  inspect*) echo other ;;",
        `  "compose port ${CANARY_FRONT_SERVICE} 80") if ${published}; then echo "${address}:${APP_COPY_PROXY_PORT}"; fi ;;`,
        '  *--force-recreate*) : > "$WORK/made" ;;',
        "esac",
      ].join("\n"),
      curl: `#!/bin/sh\necho curl >> "$WORK/calls"\nexit ${o.serves === false ? 22 : 0}`,
      sleep: '#!/bin/sh\necho "sleep $*" >> "$WORK/calls"',
    });
    write(join(work, "app/compose.yaml"), `    labels:\n      ${CANARY_FRONT_LABEL}: "new"\n`);
    const { before, after } = canaryFrontLines(plan, "web2");
    const done = runSh(
      ["set -eu", 'cd "$WORK/app"', ...before, 'echo changed >> "$WORK/calls"', ...after],
      [],
      { WORK: work.replaceAll("\\", "/"), OPSCREW_PRIVATE_IPV4: "10.110.0.3" },
    );
    const calls = readFileSync(join(work, "calls"), "utf8").trim().split("\n");
    return { ...done, calls, counted: balancerCountSeconds(plan) };
  };

  /** One provider of each kind of check. */
  const KINDS = (["own", "traffic"] as const).map((kind) => {
    const found = LB_PROVIDERS.find(({ lb }) => lb.checkPort === kind);
    if (found === undefined) throw new Error(`no provider with a check on its ${kind} port`);
    return [kind, found.id] as const;
  });

  it.each(KINDS)("waits for the balancer on both ways, and has a way back (%s)", (kind, id) => {
    const { status, output, calls, counted } = run(id, { front: true });
    expect(status, output).toBe(0);
    const at = (text: string, from = 0) => calls.findIndex((c, n) => n >= from && c.includes(text));
    // Started before the server leaves: brings it back when this script is gone.
    const back = at("exec -d app-proxy");
    const wait = Number(/sleep (\d+);/.exec(calls[back] ?? "")?.[1]);
    expect(calls[back]).toMatch(
      kind === "traffic"
        ? /sleep \d+; kamal-proxy deploy opscrew-balancer-check (?!.*127\.0\.0\.1:1 )/
        : /sleep \d+; kamal-proxy remove opscrew-leaving$/,
    );
    const leave = at("--target 127.0.0.1:1 ");
    const left = calls.findIndex((c) => /^sleep \d+$/.test(c));
    const out = Number(calls[left]?.slice("sleep ".length));
    expect(out).toBeGreaterThanOrEqual(counted);
    expect(wait).toBeGreaterThan(out);
    const order = [
      back,
      leave,
      left,
      at("docker stop front-1"),
      at("changed"),
      at("up -d --no-deps canary-front"),
      at("curl", at("changed")),
      // The next server leaves only once the balancer counts this one again.
      calls.lastIndexOf(`sleep ${counted}`),
    ];
    expect(order.every((n) => n >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(calls.at(-1)).toBe(`sleep ${counted}`);
  });

  it.each(KINDS)(
    "makes a front without its port again, and waits until it serves (%s)",
    (_, id) => {
      // Out of the load because of it: there is nothing to leave.
      const fine = run(id);
      expect(fine.output).not.toContain("without its port");
      expect(fine.calls.join("\n")).not.toContain("--force-recreate");
      const late = run(id, { port: "late" });
      expect(late.status, late.output).toBe(0);
      expect(late.output).toContain("::warning::canary-front on the server web2");
      expect(late.calls.filter((c) => c.includes("--force-recreate"))).toHaveLength(1);
      expect(late.calls.at(-1)).toBe(`sleep ${late.counted}`);
      const never = run(id, { port: "never" });
      expect(never.status).toBe(1);
      expect(never.output).toContain("does not answer its load balancer");
      // A copy the autoscaler keeps stopped answers nothing, and that is no failure.
      const stopped = run(id, { port: "late", serves: false });
      expect(stopped.status, stopped.output).toBe(0);
      expect(stopped.calls).not.toContain(`sleep ${stopped.counted}`);
    },
  );
});
