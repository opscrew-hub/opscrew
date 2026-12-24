// Feature 100 (T10019): two apps on one server share the scaling script, whichever of its versions
// each of them needs.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RECIPE } from "@opscrew/controllers/testing";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { Fleet, posix, WEB, workersOf, workersOnly } from "./__fixtures__/fleet";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  AUTOSCALE_POOL_SCRIPT_VERSION,
  AUTOSCALE_SCRIPT_VERSION,
  AUTOSCALE_WORKERS_SCRIPT_VERSION,
  type AutoscaleScriptOptions,
  autoscaleStepScripts,
  planAutoscale,
  renderAutoscaleScript,
} from "./autoscale";
import type { AutoscaleFacts } from "./facts";
import { type DesiredAutoscale, DesiredAutoscaleSchema, type HostStep } from "./types";

const { schemaVersion, controller, app, environment, ...pool } = RECIPE;

const APPS: Record<"web" | "workers" | "pool", { desired: DesiredAutoscale; version: number }> = {
  web: { desired: WEB, version: AUTOSCALE_SCRIPT_VERSION },
  workers: { desired: workersOnly(), version: AUTOSCALE_WORKERS_SCRIPT_VERSION },
  pool: {
    desired: DesiredAutoscaleSchema.parse({
      ...WEB,
      poolMode: "on-demand",
      billing: "per-copy",
      pricing: {
        billing: "per-copy",
        provider: "hetzner",
        serverType: "cpx22",
        unitMonthlyCost: 5,
        fixedMonthlyCost: 10,
        currency: "EUR",
        asOf: "2026-12-23",
      },
      pool: {
        ...pool,
        slots: pool.slots.slice(0, 1).map((slot) => ({ ...slot, name: "web-2" })),
        created: {
          interface: "wg-opscrew4",
          firstBoot: "#cloud-config\n",
          servers: [{ name: "web-2", address: "10.99.0.12", service: "app" }],
        },
      },
    }),
    version: AUTOSCALE_POOL_SCRIPT_VERSION,
  },
};
type Kind = keyof typeof APPS;

const PAIRS: [Kind, Kind][] = [
  ["web", "workers"],
  ["workers", "web"],
  ["web", "pool"],
  ["pool", "web"],
  ["workers", "pool"],
  ["pool", "workers"],
];

/** What the app's own files are: root's drop-in, the timer's, the recipe. */
const ownFiles = (step: HostStep) => {
  const lines = (autoscaleStepScripts(step).payload ?? "").split("\n");
  return lines.slice(4, 7).map((line) => Buffer.from(line, "base64").toString("utf8"));
};

/** A server as inspection reads it, after the steps that ran there. */
class Server {
  facts: AutoscaleFacts = {
    version: null,
    script: null,
    bundle: null,
    service: null,
    timer: null,
    instances: [],
  };

  plan(app: string, kind: Kind): HostStep {
    const { desired } = APPS[kind];
    const step = planAutoscale({ app, desired, facts: this.facts }).steps.at(-1);
    if (step === undefined) throw new Error("no step");
    return step;
  }

  /** Plans, and applies what the plan's own payload holds. */
  provision(app: string, kind: Kind): HostStep {
    const step = this.plan(app, kind);
    const files = (autoscaleStepScripts(step).payload ?? "")
      .split("\n")
      .map((line) => Buffer.from(line, "base64").toString("utf8"));
    const file = (i: number, mode = "644") => ({
      mode,
      owner: "root",
      sha256: sha256Hex(files[i] ?? ""),
    });
    this.facts = {
      ...this.facts,
      version: Number(/^# opscrew-autoscale version (\d+)$/m.exec(files[0] ?? "")?.[1]),
      script: file(0, "755"),
      bundle: file(1),
      service: file(2),
      timer: file(3),
      instances: [
        ...this.facts.instances.filter((item) => item.app !== app),
        {
          app,
          dropIn: file(4),
          timerDropIn: file(5),
          recipe: file(6),
          timer: { enabled: true, active: true },
        },
      ],
    };
    // The approval names the script that is now on the server.
    expect(step.params).toMatchObject({
      scriptVersion: this.facts.version,
      scriptSha256: this.facts.script?.sha256,
    });
    return step;
  }

  remove(app: string): void {
    const [step] = planAutoscale({ app, remove: true, facts: this.facts }).steps;
    expect(step?.params).toMatchObject({ remove: true, shared: false });
    this.facts = {
      ...this.facts,
      instances: this.facts.instances.filter((item) => item.app !== app),
    };
  }
}

describe("two apps with a scaling controller on one server", () => {
  it.each(PAIRS)("keeps the script that both run on: %s first, then %s", (first, second) => {
    const needed = Math.max(APPS[first].version, APPS[second].version);
    const server = new Server();
    server.provision("shop", first);
    server.provision("blog", second);
    expect(server.facts.version).toBe(needed);
    // Neither app's next provision changes anything, so they never undo each other's.
    for (const [app, kind] of [
      ["shop", first],
      ["blog", second],
      ["shop", first],
    ] as const) {
      expect(server.plan(app, kind).state).toBe("in-place");
      server.provision(app, kind);
      expect(server.facts.version).toBe(needed);
    }
  });

  it.each(PAIRS)("leaves an app's own files as they are alone: %s beside %s", (kind, other) => {
    const alone = new Server().plan("shop", kind);
    const server = new Server();
    server.provision("blog", other);
    const beside = server.plan("shop", kind);
    expect(ownFiles(beside)).toEqual(ownFiles(alone));
    const { scriptVersion, scriptSha256, ...params } = alone.params;
    expect(beside.params).toMatchObject(params);
    if (APPS[kind].version >= APPS[other].version) {
      expect(beside).toEqual(alone);
      return;
    }
    expect(beside.reason).toContain(
      `The script is version ${APPS[other].version}, which another app on this server installed`,
    );
    expect(beside.params.scriptSha256).not.toBe(scriptSha256);
    expect(beside.params.scriptVersion).not.toBe(scriptVersion);
  });

  it.each(PAIRS)("goes on after the other app is removed: %s without %s", (kind, other) => {
    const server = new Server();
    server.provision("shop", kind);
    server.provision("blog", other);
    server.remove("blog");
    // Until the next provision the higher version runs what is left.
    server.provision("shop", kind);
    expect(server.facts.version).toBe(APPS[kind].version);
    expect(server.plan("shop", kind).state).toBe("in-place");
  });

  it("doesn't count an app whose controller is gone, and stays blocked by a newer CLI's script", () => {
    const server = new Server();
    server.provision("blog", "pool");
    const left = { dropIn: null, timerDropIn: null, recipe: null };
    const timer = { enabled: false, active: false };
    const facts = { ...server.facts, instances: [{ app: "blog", ...left, timer }] };
    const plan = (version: number) =>
      planAutoscale({ app: "shop", desired: WEB, facts: { ...facts, version } }).steps[0];
    expect(plan(AUTOSCALE_POOL_SCRIPT_VERSION)).toMatchObject({
      state: "change",
      params: { scriptVersion: AUTOSCALE_SCRIPT_VERSION },
    });
    server.facts = { ...server.facts, version: AUTOSCALE_POOL_SCRIPT_VERSION + 1 };
    expect(server.plan("shop", "web").state).toBe("blocked");
  });

  it("refuses a step whose script is lower than its recipe needs, or isn't the one it names", () => {
    const step = new Server().plan("shop", "workers");
    const withScript = (version: number, sha256: string) => () =>
      autoscaleStepScripts({
        ...step,
        params: { ...step.params, scriptVersion: version, scriptSha256: sha256 },
      });
    const web = sha256Hex(renderAutoscaleScript());
    const forPool = sha256Hex(renderAutoscaleScript({ pool: true }));
    expect(withScript(AUTOSCALE_POOL_SCRIPT_VERSION, forPool)).not.toThrow();
    for (const [version, sha256] of [
      [AUTOSCALE_SCRIPT_VERSION, web],
      [AUTOSCALE_WORKERS_SCRIPT_VERSION, forPool],
      [AUTOSCALE_POOL_SCRIPT_VERSION, web],
      [AUTOSCALE_POOL_SCRIPT_VERSION + 1, forPool],
    ] as const) {
      expect(withScript(version, sha256)).toThrow(/re-plan before applying/);
    }
  });

  it.skipIf(!SH_AVAILABLE)(
    "doesn't put a lower one back with a plan from before the other app came",
    async () => {
      const root = await tempDir("opscrew-shared-script-");
      const at = (path: string) => join(root, path);
      const put = (path: string, text: string) => {
        mkdirSync(join(at(path), ".."), { recursive: true });
        writeFileSync(at(path), text, "utf8");
      };
      const scripts = autoscaleStepScripts(new Server().plan("shop", "web"));
      const run = (script: string) => {
        const path = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
        expect(script).toContain(path);
        const res = spawnSync("sh", ["-s"], {
          input: script
            .replace(path, "PATH=/usr/bin:/bin")
            // The files' lines, which come after the script on a server.
            .replace(/^IFS= read -r .*$/gm, "")
            .replaceAll("'/usr/local/lib/opscrew", `'${posix(at("lib"))}`)
            .replaceAll("'/etc/systemd/system", `'${posix(at("units"))}`)
            .replaceAll("'/srv/apps", `'${posix(at("apps"))}`),
          encoding: "utf8",
        });
        return `${res.status} ${res.stdout}${res.stderr}`.trim();
      };
      const installed = renderAutoscaleScript({ pool: true });
      put("lib/autoscale.sh", installed);
      put("units/opscrew-autoscale@shop.service.d/recipe.conf", "[Service]\n");
      expect(run(scripts.check)).toBe("0 state=change");
      put("units/opscrew-autoscale@blog.service.d/recipe.conf", "[Service]\n");
      const refusal = `1 Another app on this server uses version ${AUTOSCALE_POOL_SCRIPT_VERSION} of the scaling script, and this plan would put version ${AUTOSCALE_SCRIPT_VERSION} in its place. Run the command again: its new plan keeps version ${AUTOSCALE_POOL_SCRIPT_VERSION}.`;
      expect(run(scripts.check)).toBe(refusal);
      expect(run(scripts.apply)).toBe(refusal);
      expect(readFileSync(at("lib/autoscale.sh"), "utf8")).toBe(installed);
      // Planned beside it, the same app has nothing against it.
      const server = new Server();
      server.provision("blog", "pool");
      const beside = autoscaleStepScripts(server.plan("shop", "web"));
      expect(run(beside.check)).toBe("0 state=change");
      for (const script of [beside.check, beside.apply, beside.verify]) {
        expect(shSyntax(script)).toEqual({ ok: true, stderr: "" });
      }
    },
    60_000,
  );
});

describe.skipIf(!SH_AVAILABLE)("a recipe on the script another app needs", () => {
  /** A busy time, a pause, a server that is silent for a while, and a quiet time, on `script`. */
  async function times(desired: DesiredAutoscale, script: AutoscaleScriptOptions) {
    const fleet = await Fleet.create(desired, script);
    fleet.set("app", "mailer", 1);
    fleet.write("stops-at-once", "");
    const seen: unknown[] = [];
    for (let i = 0; i < 12; i += 1) {
      const busy = i < 5;
      fleet.write("web-cpu", busy ? "95\n" : "5\n");
      fleet.backlog("mailer", busy ? "echo 80" : "echo 0");
      if (i === 2) fleet.write("apps/shop/.controllers/paused", "{}");
      if (i === 3) rmSync(join(fleet.ctrl, "paused"));
      if (i === 5) fleet.write("silent-web-2", "");
      if (i === 6) rmSync(join(fleet.root, "silent-web-2"));
      const events = fleet.run(i * 300);
      seen.push([events, fleet.read("apps/shop/.controllers/autoscale.run")]);
      // Whether the web copy runs is what its server was told last.
      if (events.includes("start web-2")) fleet.write("web-2", "true\n");
      if (events.includes("stop web-2")) fleet.write("web-2", "false\n");
    }
    const files = fleet.everything().replaceAll(posix(fleet.root), "");
    return { seen, actions: fleet.actions, files };
  }

  // The fake web copy is always at 50%: quiet enough to stop it, once the app's server is too.
  const triggers = WEB.triggers.map((trigger) => ({ ...trigger, scaleInBelow: 60 }));
  const web: DesiredAutoscale = { ...WEB, triggers };

  const cases: [string, DesiredAutoscale, AutoscaleScriptOptions[]][] = [
    ["web copies", web, [{}, { workers: true }, { pool: true }]],
    ["workers", workersOnly(), [{ workers: true }, { pool: true }]],
    ["both", { ...web, workers: workersOf() }, [{ workers: true }, { pool: true }]],
  ];

  it.each(cases)(
    "scales %s as on its own",
    async (_what, desired, scripts) => {
      const [own, ...higher] = await Promise.all(scripts.map((script) => times(desired, script)));
      const actions = own?.actions.map((entry) => entry.action);
      expect(actions).toEqual(expect.arrayContaining(["scale-out", "scale-in"]));
      expect(higher.length).toBeGreaterThan(0);
      for (const each of higher) expect(each).toEqual(own);
    },
    900_000,
  );
});
