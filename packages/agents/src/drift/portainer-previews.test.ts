import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import type { ExtraService } from "../portainer/__fixtures__/swarm";
import {
  GATE,
  type GateWorldOptions,
  gateStack,
  gateToken,
  gateWorld,
  PACKAGE_TOKEN,
  PORTAINER_TOKEN,
  RECIPE,
  STRIPE,
  TUNNEL_TOKEN,
  WORKFLOW,
} from "../previews/__fixtures__/gate";
import { previewGateTokenFile } from "../previews/gate-tokens";
import { portainerValueKeyFile } from "../provision/portainer";
import { previewDeploymentFiles } from "../provision/render";
import { writeFakeState } from "../testing";
import { runDrift } from "./run";

/** The gate set up, and then `opscrew drift` (what each run changes in Portainer is nothing). */
async function provisioned(options: GateWorldOptions = {}) {
  const services: ExtraService[] = [];
  const w = await gateWorld({ ...options, portainer: { services, ...options.portainer } });
  await w.run();
  w.engine.scenario.changes = [];
  await writeFakeState(w.first.deps.paths);
  const drift = async () => {
    const before = w.fake.mutations().length;
    const { deps, handler } = await w.deps();
    const report = await runDrift(deps, { services: w.services });
    expect(w.fake.mutations()).toHaveLength(before);
    expect(handler.requests).toEqual([]);
    const said = JSON.stringify([report, deps.audit.entries]) + deps.reporter.text();
    for (const secret of [STRIPE, TUNNEL_TOKEN, PORTAINER_TOKEN, PACKAGE_TOKEN]) {
      expect(said).not.toContain(secret);
    }
    return report;
  };
  return { ...w, others: services, drift };
}

describe.skipIf(!findExecutable("git"))("opscrew drift for previews behind the gate", () => {
  let w: Awaited<ReturnType<typeof provisioned>>;
  beforeEach(async () => {
    w = await provisioned();
  }, 120_000);

  it("finds nothing right after provision", async () => {
    const report = await w.drift();
    expect(report.portainer?.differences).toEqual([]);
    expect(report.files).toEqual({ changed: [], created: [] });
    expect(report.notes).toEqual(["The generated files were last written by OpsCrew 0.0.0-test."]);
    expect(report).toMatchObject({ drift: [], pending: [], provider: "portainer" });
  }, 60_000);

  it("finds a changed stack file, a stopped gate, a missing config and another stack", async () => {
    const stack = gateStack(w);
    if (stack === undefined) throw new Error("no gate");
    stack.file = `${stack.file}\n# changed in Portainer\n`;
    stack.Status = 2;
    const [config] = [...w.fake.configs.keys()];
    w.fake.configs.delete(config as string);
    w.others.push({ name: "shop_db", stack: "shop", image: "postgres:17" });
    const report = await w.drift();
    const titles = report.portainer?.differences.map(({ title }) => title) ?? [];
    expect(titles).toEqual([
      expect.stringContaining('This Docker Swarm also has "shop"'),
      "The preview gate's stack file is not the one the plan makes.",
      "The preview gate is stopped in Portainer.",
      `The Swarm lacks the gate's config ${config}.`,
    ]);
    expect(titles.join("\n")).not.toContain("Nothing was changed.");
    expect(report.portainer?.differences[1]?.detail).toContain("`opscrew provision --env preview`");
    expect(report.clean).toBe(false);
  }, 60_000);

  it("finds a value that changed on either side, by its name only", async () => {
    const value = fakeSecret("stripe-live-key", "gate drift");
    await writeFile(join(w.root, ".env.preview"), `STRIPE_SECRET_KEY=${value}\n`);
    const report = await w.drift();
    expect(report.portainer?.differences.map(({ title }) => title)).toEqual([
      "The preview gate's OPSCREW_PREVIEW_VALUES in Portainer differs from what OpsCrew sends now.",
    ]);
    expect(JSON.stringify(report)).not.toContain(value);
  }, 60_000);

  it("says that the gate is gone, or that a stack of its name isn't OpsCrew's", async () => {
    const stack = gateStack(w);
    if (stack === undefined) throw new Error("no gate");
    stack.file = "services:\n  app:\n    image: nginx\n";
    expect((await w.drift()).portainer?.differences.map(({ title }) => title)).toEqual([
      `Portainer has a stack named ${GATE} that OpsCrew didn't create. Remove or rename it, then run the command again.`,
    ]);
    w.fake.stacks.splice(0, w.fake.stacks.length);
    expect((await w.drift()).portainer?.differences.map(({ title }) => title)).toEqual([
      "The preview gate is not in your Portainer.",
    ]);
  }, 60_000);

  it("finds an edited recipe and workflow in the repository", async () => {
    const settings = join(w.root, RECIPE, "settings.env");
    await writeFile(settings, (await readFile(settings, "utf8")).replace("CAP=3", "CAP=30"));
    await writeFile(join(w.root, WORKFLOW), "name: mine\n");
    const report = await w.drift();
    expect(report.files.changed).toEqual([WORKFLOW, `${RECIPE}/settings.env`].sort());
    expect(report.portainer?.differences).toEqual([]);
  }, 60_000);

  it("compares what another computer can, and says what it can't", async () => {
    const { paths } = w.first.deps;
    const token = await gateToken(w);
    await rm(previewGateTokenFile(paths).file);
    await rm(portainerValueKeyFile(paths));
    await rm(join(w.root, ".env.preview"));
    const report = await w.drift();
    expect(report.portainer?.differences).toEqual([]);
    expect(report.files).toEqual({ changed: [], created: [] });
    expect(report.notes?.join("\n")).toContain("its value key for your Portainer is on the comp");
    expect(JSON.stringify(report)).not.toContain(token);
    // Nothing was made to compare with.
    const missing = await readFile(previewGateTokenFile(paths).file).catch(() => undefined);
    expect(missing).toBeUndefined();

    await rm(join(w.root, RECIPE, "gate/swarm-stack.yaml"));
    const blind = await w.drift();
    expect(blind.notes?.join("\n")).toContain("did not compare the preview gate or its recipe");
    expect(blind.portainer?.differences).toEqual([]);
  }, 60_000);
});

describe.skipIf(!findExecutable("git"))("opscrew render for previews behind the gate", () => {
  it("leaves the recipe out until provision has read the Swarm, then renders what it wrote", async () => {
    const w = await gateWorld();
    const { deps } = await w.deps();
    const options = { services: w.services, createDeployKey: false };
    const before = await previewDeploymentFiles(deps, options);
    expect(before.created).toContain(WORKFLOW);
    expect(before.created.some((file) => file.startsWith(RECIPE))).toBe(false);
    expect(deps.reporter.text()).toContain("opscrew provision --env preview");
    expect(w.fake.calls).toEqual([]);

    await w.run();
    const after = await previewDeploymentFiles((await w.deps()).deps, options);
    expect(after).toMatchObject({ created: [], changed: [] });
    expect(after.unchanged).toEqual(expect.arrayContaining([WORKFLOW, `${RECIPE}/recipe.sha256`]));
  }, 120_000);
});
