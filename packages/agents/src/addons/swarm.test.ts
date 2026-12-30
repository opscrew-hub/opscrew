import { readFile } from "node:fs/promises";
import { findExecutable, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  readArtifact,
  serializeArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDrift } from "../drift";
import {
  forbiddenIn,
  portainerProject,
  provisionPortainerProject,
} from "../drift/__fixtures__/portainer-project";
import { portainerDisable, portainerEnable, portainerStatus } from "../portainer";
import { type SwarmPortainer, swarmPlan } from "../portainer/__fixtures__/swarm";
import { rotateBeszel } from "../rotate/addons-beszel";
import { rotatePortainerPassword } from "../rotate/addons-portainer";
import { credentialInventory } from "../rotate/inventory";
import { componentStatusReport } from "../status";
import {
  createTestPhaseDeps,
  ownSwarmPlan,
  portainerPlan,
  ScriptedApprovalHandler,
} from "../testing";
import {
  type AddonEnableOptions,
  addonDisable,
  addonEnable,
  addonOpen,
  addonStatus,
  addonStatusTexts,
} from "./index";
import { readBeszelSecrets, readGrafanaToken } from "./secrets";
import {
  describeSwarmAddon,
  swarmAddonStatusLines,
  swarmAddonsOf,
  withSwarmOwners,
  withSwarmServices,
} from "./swarm";

type Kind = Parameters<typeof addonEnable>[2];

const HUB_KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${"A".repeat(48)}`;
const GRAFANA = {
  metricsUrl: "https://prom.example.com/api/prom/push",
  metricsUser: "123",
  logsUrl: "https://logs.example.com/loki/api/v1/push",
  logsUser: "456",
};
const GITEA = { hostname: "git.example.com", adminEmail: "admin@example.com" };
const HEADSCALE = { hostname: "hs.example.com" };

/** The command run on `plan` in a project of its own, and the plan it leaves. */
async function project(plan: DeployPlan, env: Record<string, string> = {}) {
  const deps = await createTestPhaseDeps({
    env,
    approvalHandler: new ScriptedApprovalHandler(() => false),
  });
  let current = plan;
  const saved = () => readArtifact("plan", deps.paths.files.plan);
  return {
    deps,
    saved,
    enable: async (kind: Kind, options: AddonEnableOptions = {}) => {
      const result = await addonEnable(deps, current, kind, options);
      current = await saved();
      return result;
    },
    disable: async (kind: Kind, options: Parameters<typeof addonDisable>[3] = {}) => {
      const result = await addonDisable(deps, current, kind, options);
      current = await saved();
      return result;
    },
    plan: () => current,
  };
}

describe("opscrew addon on a Docker Swarm (113, FR-11318)", () => {
  it.each([
    ["the user's own", ownSwarmPlan()],
    ["one in their Portainer", swarmPlan()],
  ])("turns each add-on on and off in the plan alone: %s", async (_where, plan) => {
    const token = fakeSecret("generic-password", "grafana-cloud");
    const p = await project(plan, { OPSCREW_GRAFANA_CLOUD_TOKEN: token });
    const enabled: [Kind, AddonEnableOptions][] = [
      ["monitoring", { metricsDays: 30 }],
      ["beszel", {}],
      ["grafana-cloud", GRAFANA],
      ["gitea", GITEA],
      ["headscale", HEADSCALE],
    ];
    for (const [kind, options] of enabled) {
      const result = await p.enable(kind, options);
      expect(result).toMatchObject({ applied: false, hostApplied: false, hostPlanHashes: [] });
      expect(result.status.swarm?.map(({ addon }) => addon)).toContain(kind);
    }
    expect(p.plan()).toMatchObject({
      observability: {
        monitoring: {
          where: { kind: "app" },
          retention: { metricsDays: 30, logsDays: 7, metricsMaxGb: 5 },
        },
        beszel: { mode: "hub", access: "local" },
        grafanaCloud: { logSampling: 100 },
      },
      gitea: {
        hostname: "git.example.com",
        database: "sqlite",
        appIntegration: { enabled: false },
      },
      headscale: { hostname: "hs.example.com" },
    });
    const said = p.deps.reporter.text();
    expect(said).toContain("`opscrew provision` shows the plan of the stack opscrew-gitea");
    expect(said.includes("AllowBindMountsForRegularUsers")).toBe(plan.target.provider !== "own");
    // Nobody was asked for an approval, since nothing was changed.
    expect(p.deps.audit.entries).toEqual([]);
    expect(await readGrafanaToken(p.deps)).toBe(token);
    expect(`${said}${serializeArtifact("plan", p.plan())}`).not.toContain(token);

    const hub = await readBeszelSecrets(p.deps);
    for (const [kind] of enabled) await p.disable(kind);
    expect(p.plan()).toEqual({ ...plan, updatedAt: p.plan().updatedAt });
    // The kept data goes on expecting what OpsCrew made; a token of the user's account goes.
    expect(await readBeszelSecrets(p.deps)).toEqual(hub);
    expect(await readGrafanaToken(p.deps)).toBeUndefined();
    expect(p.deps.reporter.text()).toContain(
      "docker volume ls --filter label=com.docker.stack.namespace=opscrew-gitea",
    );
  });

  it("refuses what a stack on a Swarm can't do, and changes nothing", async () => {
    const plan = swarmPlan();
    const p = await project(plan);
    const refused: [Kind, AddonEnableOptions, RegExp][] = [
      ["monitoring", { on: "server" }, /`--on server` does not apply/],
      ["monitoring", { newServer: true }, /`--new-server` does not apply/],
      ["monitoring", { metricsDays: 400 }, /--metrics-days must be a whole number/],
      ["beszel", { access: "subdomain", hostname: "b" }, /`--access subdomain` does not apply/],
      ["gitea", { ...GITEA, database: "postgres" }, /`--database postgres` does not apply/],
      ["gitea", { ...GITEA, webhookPath: "/hook" }, /`--webhook-path` does not apply/],
      ["grafana-cloud", { ...GRAFANA, mode: "hub" }, /are Beszel's options/],
      ["grafana-cloud", GRAFANA, /access policy token/],
      [
        "beszel",
        { mode: "agent", hubUrl: "https://hub.example.com", hubKey: HUB_KEY },
        /the token/,
      ],
    ];
    for (const [kind, options, message] of refused) {
      await expect(addonEnable(p.deps, plan, kind, options), kind).rejects.toThrow(message);
    }
    await expect(addonDisable(p.deps, plan, "gitea", { keepData: false })).rejects.toThrow(
      /never deletes an add-on's data/,
    );
    await expect(p.saved()).rejects.toThrow();
  });

  it("keeps refusing them on a Portainer without a Swarm", async () => {
    const plan = portainerPlan();
    const p = await project(plan);
    for (const [kind, options] of [
      ["monitoring", {}],
      ["beszel", {}],
      ["grafana-cloud", GRAFANA],
      ["gitea", GITEA],
      ["headscale", HEADSCALE],
    ] as [Kind, AddonEnableOptions][]) {
      await expect(addonEnable(p.deps, plan, kind, options), kind).rejects.toThrow(
        /changes nothing/,
      );
    }
  });

  it("goes from Beszel's hub to agent mode only once the user gave the history up", async () => {
    const p = await project(ownSwarmPlan(), { OPSCREW_BESZEL_TOKEN: sha256Hex("t").slice(0, 36) });
    const agent = { mode: "agent" as const, hubUrl: "https://hub.example.com", hubKey: HUB_KEY };
    await p.enable("beszel");
    await expect(p.enable("beszel", agent)).rejects.toThrow(/does not switch it to agent mode/);
    await p.disable("beszel");
    await expect(p.enable("beszel", agent)).rejects.toMatchObject({
      hint: expect.stringContaining("delete the volume opscrew-beszel_beszel_data"),
    });
  });

  it("says that a new token needs every app that uses the add-on to turn it off first", async () => {
    const p = await project(ownSwarmPlan(), {
      OPSCREW_GRAFANA_CLOUD_TOKEN: fakeSecret("generic-password", "token"),
    });
    await p.enable("grafana-cloud", GRAFANA);
    p.deps.reporter.lines.length = 0;
    p.deps.env.OPSCREW_GRAFANA_CLOUD_TOKEN = fakeSecret("generic-password", "another token");
    await p.enable("grafana-cloud", GRAFANA);
    expect(p.deps.reporter.text()).toContain("in the project of every app that uses it");
  });

  it("says whose settings a stack has when they are another project's", async () => {
    const p = await project(ownSwarmPlan());
    await p.enable("gitea", GITEA);
    const [state] = withSwarmServices(swarmAddonsOf(p.deps, p.plan()), [
      { stack: "opscrew-gitea", name: "opscrew-gitea_gitea", replicas: "1/1" },
    ]);
    if (state === undefined) throw new Error("Gitea is off.");
    const of = (owner?: string) =>
      withSwarmOwners([state], "opscrew-shop", {
        "opscrew-gitea": owner === undefined ? {} : { owner },
      })[0] as typeof state;
    for (const mine of [of(), of("opscrew-shop")]) {
      expect(mine).toEqual(state);
      expect(describeSwarmAddon(mine)).not.toContain("has the settings of");
    }
    const text = describeSwarmAddon(of("opscrew-blog"));
    expect(text).toContain("The stack opscrew-gitea has the settings of opscrew-blog");
    expect(text).toContain("a password for it is in that project's files");
    const lines = await swarmAddonStatusLines(p.deps, p.plan(), async () => [of("opscrew-blog")]);
    expect(lines.at(-1)).toMatch(/runs\. It has the settings of opscrew-blog\.$/);
  });

  it("says how to reach each add-on, and rotates none", async () => {
    const p = await project(ownSwarmPlan());
    await p.enable("gitea", GITEA);
    await p.enable("beszel");
    p.deps.reporter.lines.length = 0;
    const status = await addonStatus(p.deps, p.plan());
    const texts = addonStatusTexts(status, "shop", new Date(0));
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("ssh -N -L 8090:127.0.0.1:8090");
    expect(texts[1]).toContain("127.0.0.1:3001");
    expect(texts[1]).toContain("https://git.example.com");
    for (const text of texts) expect(p.deps.reporter.text()).toContain(text);
    await addonOpen(p.deps, p.plan(), "beszel");
    await expect(addonOpen(p.deps, p.plan(), "monitoring")).rejects.toThrow(/is off/);
    const deployed = {
      ...p.plan(),
      deployment: { ...p.plan().deployment, lastApplyAt: "2026-12-30T00:00:00.000Z" },
    };
    await expect(rotateBeszel(p.deps, deployed)).rejects.toThrow(/does not rotate/);
  });
});

describe("opscrew portainer on the user's own Docker Swarm (113, FR-11318)", () => {
  it("only writes the plan, says how to open it, and has no password of it", async () => {
    const p = await project(ownSwarmPlan());
    await writeArtifact("plan", p.deps.paths.files.plan, ownSwarmPlan());
    for (const options of [
      { subdomain: "portainer", allowEmails: ["me@example.com"] },
      { planOnly: true },
      { approvePlanHashes: ["0".repeat(64)] },
    ]) {
      await expect(portainerEnable(p.deps, options)).rejects.toThrow(/only writes the plan/);
    }
    const on = await portainerEnable(p.deps);
    expect(on).toMatchObject({ applied: false, hostApplied: false, files: ["opscrew/plan.yaml"] });
    const plan = await p.saved();
    expect(plan.portainer).toMatchObject({ enabled: true, access: "local" });
    expect(p.deps.audit.entries.filter(({ kind }) => kind === "approval")).toEqual([]);
    await portainerStatus(p.deps);
    expect(p.deps.reporter.text()).toContain("ssh -N -L 9443:127.0.0.1:9443");
    expect(p.deps.reporter.text()).not.toContain("admin password");
    await expect(rotatePortainerPassword(p.deps, plan)).rejects.toThrow(/yourself/);
    await addonEnable(p.deps, plan, "beszel");
    const listed = await credentialInventory(p.deps, await p.saved());
    expect(listed.filter(({ kind }) => kind === "add-on")).toEqual([]);
    await expect(portainerDisable(p.deps, { deleteData: true })).rejects.toThrow(/--delete-data/);
    await portainerDisable(p.deps);
    expect((await p.saved()).portainer).toBeUndefined();
  });
});

describe.skipIf(!findExecutable("git"))("an add-on's life on a Swarm in Portainer (113)", () => {
  it("is turned on, deployed by provision, read by status and drift, and removed", async () => {
    const s = await portainerProject({
      plan: swarmPlan(),
      swarm: true,
      answer: ({ confirmPhrase }) => ({
        approved: true,
        ...(confirmPhrase === undefined ? {} : { confirmation: confirmPhrase }),
      }),
    });
    const fake = s.fake as SwarmPortainer;
    const saved = () => readArtifact("plan", s.deps.paths.files.plan);
    const stacks = () =>
      fake.stacks
        .map(({ Name }) => Name)
        .filter((name) => !name.startsWith("opscrew-shop"))
        .sort();
    const differences = async () =>
      ((await runDrift(s.deps, { services: s.services })).portainer?.differences ?? [])
        .map(({ title }) => title)
        .filter((title) => title.startsWith("Add-on stack"));
    for (const [kind, options] of [
      ["monitoring", {}],
      ["beszel", {}],
      ["gitea", GITEA],
      ["headscale", HEADSCALE],
    ] as [Kind, AddonEnableOptions][]) {
      await addonEnable(s.deps, await saved(), kind, options);
    }
    await provisionPortainerProject(s);
    const all = ["opscrew-beszel", "opscrew-gitea", "opscrew-headscale", "opscrew-monitoring"];
    expect(stacks()).toEqual(all);
    // Each with exactly the values its stack file has a place for, no password but by its name.
    for (const { Name, Env, file } of fake.stacks.filter(({ Name }) => all.includes(Name))) {
      const wanted = [...new Set([...(file ?? "").matchAll(/(?<!\$)\$\{([A-Z_]+)\}/g)])]
        .map(([, name]) => name)
        .sort();
      expect([...new Set(wanted)], Name).toEqual((Env ?? []).map(({ name }) => name).sort());
      for (const { value } of fake.secrets.values()) {
        expect(`${file}${JSON.stringify(Env)}`).not.toContain(value.split("\n")[1] ?? value);
      }
    }
    expect(fake.secrets.size).toBe(4);

    const report = await componentStatusReport(s.deps, await saved(), { services: s.services });
    expect(report.lines.join("\n")).toContain(
      "Self-hosted Gitea: every service of the stack opscrew-gitea runs.",
    );
    expect(await differences()).toEqual([]);

    fake.waiting.add("opscrew-gitea");
    expect(await differences()).toEqual(["Add-on stack opscrew-gitea does not run whole"]);
    const status = await addonStatus(s.deps, await saved(), { services: s.services });
    const services = status.swarm?.find(({ addon }) => addon === "gitea")?.services ?? [];
    expect([...services].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "gitea", running: 0, wanted: 1 },
      { name: "gitea-setup", running: 0, wanted: 1 },
    ]);
    fake.waiting.clear();
    expect(status.swarm?.some(({ owner }) => owner !== undefined)).toBe(false);
    const gitea = fake.stacks.find(({ Name }) => Name === "opscrew-gitea");
    const file = gitea?.file ?? "";
    expect(file).toContain("dev.opscrew.addon-owner: opscrew-shop");
    if (gitea !== undefined)
      gitea.file = file.replaceAll("owner: opscrew-shop", "owner: opscrew-blog");
    const other = await addonStatus(s.deps, await saved(), { services: s.services });
    expect(other.swarm?.flatMap(({ addon, owner }) => (owner ? [[addon, owner]] : []))).toEqual([
      ["gitea", "opscrew-blog"],
    ]);
    if (gitea !== undefined) gitea.file = file;

    // Changed in the plan, then turned off.
    await addonEnable(s.deps, await saved(), "monitoring", { metricsDays: 3 });
    await addonDisable(s.deps, await saved(), "beszel");
    expect(await differences()).toEqual([
      "Add-on stack opscrew-monitoring differs from the plan",
      "Add-on stack opscrew-beszel is still on the Swarm after it was turned off",
    ]);
    await provisionPortainerProject(s);
    expect(stacks()).toEqual(all.filter((name) => name !== "opscrew-beszel"));
    expect([...fake.secrets.values()].map(({ addon }) => addon)).toEqual(["gitea"]);
    expect(await differences()).toEqual([]);

    const shown = `${s.deps.reporter.text()}${JSON.stringify(s.deps.audit.entries)}${await readFile(s.deps.paths.files.plan, "utf8")}`;
    for (const secret of forbiddenIn(s)) expect(shown).not.toContain(secret);
    for (const { value } of fake.secrets.values()) expect(shown).not.toContain(value);
  });
});
