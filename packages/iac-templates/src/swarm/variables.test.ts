// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm interpolation in expected YAML, not JavaScript templates.
import { readdirSync, readFileSync } from "node:fs";
import { type AppBuild, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import {
  PORTAINER_STACK_VARIABLES,
  portainerSecretVariables,
  portainerServiceVariable,
  portainerStackEnvKeys,
} from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { withBuild } from "../workflow/__fixtures__/plans";
import { renderSwarmStack, swarmAppVariable, swarmStackEnvKeys } from "./index";
import { swarmOwnVariables } from "./variables";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
type Doc = { services: Record<string, { environment?: Record<string, string> }> };

/** `shop` in Portainer with every kind of container, each with the app's variables `names`. */
function appWith(names: string[], swarm = true): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "tunnel" }, postgres: true });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      releaseCommand: "bin/migrate",
      env: names.map((name) => ({ name, secret: true, source: "user" })),
    },
    deploy: { ...base.deploy, snapshots: false },
    target: { ...base.target, ...(swarm ? { swarm: true } : {}) },
    processes: {
      workers: [{ name: "mail", command: "node w.js", source: "user" }],
      cron: [{ name: "tidy", schedule: "0 3 * * *", command: "node c.js" }],
    },
    companions: [
      {
        name: "index",
        image: { repository: "example/index", tag: "1", digest: `sha256:${"b".repeat(64)}` },
        memoryMb: 256,
        ...(names.length === 0 ? {} : { envFrom: names }),
      },
    ],
  });
}

const render = (plan: DeployPlan) =>
  renderSwarmStack(plan, testContext(), { configs: "external", dataNodeId: NODE });

describe("the app's variables in a Swarm stack's environment (#670)", () => {
  it("keeps a name OpsCrew or Docker Compose uses under another one, no two under the same", () => {
    expect(swarmAppVariable("STRIPE_KEY")).toBe("STRIPE_KEY");
    expect(swarmAppVariable("MY_OPSCREW_KEY")).toBe("MY_OPSCREW_KEY");
    const names = [
      "OPSCREW_TOKEN",
      "opscrew_token",
      "COMPOSE_FILE",
      "Compose_File",
      "OPSCREW_APPENV_OPSCREW_TOKEN",
      "OPSCREW_APPENV_COMPOSE_FILE",
      "OPSCREW_APPENV_OPSCREW_APPENV_OPSCREW_TOKEN",
      "STRIPE_KEY",
    ];
    const held = names.map(swarmAppVariable);
    expect(new Set(held).size).toBe(names.length);
    expect(held[0]).toBe("OPSCREW_APPENV_OPSCREW_TOKEN");
    expect(held[4]).toBe("OPSCREW_APPENV_OPSCREW_APPENV_OPSCREW_TOKEN");
    // An app variable called as one of OpsCrew's own in the stack never takes its place.
    const own = [
      ...Object.values(PORTAINER_STACK_VARIABLES),
      ...portainerSecretVariables(appWith([])).map(({ variable }) => variable),
      portainerServiceVariable("appenv", "password"),
    ];
    for (const name of own) {
      expect(name).not.toMatch(/^OPSCREW_APPENV_/);
      expect(own).not.toContain(swarmAppVariable(name));
    }
  });

  it("gives them under their own names to the app, its workers, cron, release command and companions", () => {
    const names = ["OPSCREW_TOKEN", "COMPOSE_PROJECT_NAME", "OPSCREW_DB_PASSWORD", "STRIPE_KEY"];
    const plan = appWith(names);
    const { stack } = render(plan);
    const { services } = parse(stack.content) as Doc;
    const release = stack.content
      .split("\n")
      .filter((line) => line.startsWith("#release# "))
      .map((line) => line.slice("#release# ".length))
      .join("\n");
    const running = parse(`services:\n${release}`) as Doc;
    const given = {
      OPSCREW_TOKEN: "${OPSCREW_APPENV_OPSCREW_TOKEN}",
      COMPOSE_PROJECT_NAME: "${OPSCREW_APPENV_COMPOSE_PROJECT_NAME}",
      OPSCREW_DB_PASSWORD: "${OPSCREW_APPENV_OPSCREW_DB_PASSWORD}",
      STRIPE_KEY: "${STRIPE_KEY}",
    };
    for (const name of ["app", "mail", "cron", "index"]) {
      expect(services[name]?.environment, name).toMatchObject(given);
    }
    expect(running.services.release?.environment).toMatchObject(given);
    // OpsCrew's own of the same name still goes to the database alone.
    expect(services.db?.environment?.POSTGRES_PASSWORD).toBe("${OPSCREW_DB_PASSWORD}");
    const keys = swarmStackEnvKeys(stack.content);
    expect(keys).toEqual(expect.arrayContaining(names.map(swarmAppVariable)));
    expect(keys).not.toContain("COMPOSE_PROJECT_NAME");
    expect(keys).not.toContain("OPSCREW_TOKEN");
    expect(portainerStackEnvKeys(plan).app).toEqual(expect.arrayContaining(names));
    // A single Docker host in Portainer still refuses them: its stack has no other name for them.
    expect(() => portainerStackEnvKeys(appWith(["OPSCREW_TOKEN"], false))).toThrow(
      /OPSCREW_TOKEN starts with OPSCREW_/,
    );
  });

  it("refuses only the names OpsCrew sets itself in the same container, by the name", () => {
    for (const name of ["OPSCREW_RUN", "OPSCREW_RELEASE"]) {
      expect(() => render(appWith([name, "OPSCREW_TOKEN"]))).toThrow(
        expect.objectContaining({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining(
            `the app's variable ${name}, which OpsCrew sets itself in the app's containers`,
          ),
          hint: expect.stringContaining(`rename ${name} in the app and in opscrew/plan.yaml`),
        }),
      );
    }
    // The image of a runtime works with its own; any other app may use the name.
    const plan = withBuild(appWith(["OPSCREW_PYTHON_WORKERS"]), "generated-dockerfile", {
      language: "python",
      version: "3.13",
    });
    expect(() => render(plan)).not.toThrow();
    const build = { ...plan.app.build, pythonRuntime: "gunicorn" } as AppBuild;
    expect(() => render({ ...plan, app: { ...plan.app, build } })).toThrow(
      /the app's variable OPSCREW_PYTHON_WORKERS, which/,
    );
  });

  it("knows every variable of OpsCrew's own that a runtime's image reads or sets", () => {
    const withRuntime = (runtime: Partial<AppBuild>): DeployPlan => {
      const plan = appWith([]);
      const build = { builder: "generated-dockerfile", ...runtime } as AppBuild;
      return { ...plan, app: { ...plan.app, build } };
    };
    const runtimes = [
      {
        folder: "php",
        family: /^OPSCREW_(?:PHP|FPM)_/,
        plan: withRuntime({ phpRuntime: "php-fpm" }),
      },
      {
        folder: "python",
        family: /^OPSCREW_PYTHON_/,
        plan: withRuntime({ pythonRuntime: "gunicorn" }),
      },
      { folder: "ruby", family: /^OPSCREW_RUBY_/, plan: withRuntime({ rubyRuntime: "puma" }) },
      { folder: "js", family: /^OPSCREW_NODE_/, plan: withRuntime({ jsRuntime: "node" }) },
    ];
    for (const { folder, family, plan } of runtimes) {
      const at = new URL(`../${folder}/`, import.meta.url);
      const written = readdirSync(at)
        .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
        .flatMap((file) => readFileSync(new URL(file, at), "utf8").match(/OPSCREW_[A-Z_]+/g) ?? [])
        .filter((name) => family.test(name) && !name.endsWith("_"));
      const known = swarmOwnVariables(plan).filter((name) => family.test(name));
      expect(known.sort(), folder).toEqual([...new Set(written)].sort());
    }
    expect(swarmOwnVariables(appWith([]))).toEqual(["OPSCREW_RUN", "OPSCREW_RELEASE"]);
  });
});
