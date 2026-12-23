import { findExecutable } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { inEnvironment } from "../promote/__fixtures__/world";
import {
  BUILT_IMAGE,
  type MoveHarness,
  type MoveHarnessOptions,
  moveHarness,
  OLD_IPV4,
  PromotedWorkflow,
} from "../testing";
import { caught, crashAfter, run } from "./__fixtures__/assert";
import { finishRetarget } from "./finish";

/** The image the old server's app container runs ({@link MoveHarness.hosts}' seed). */
const RUNNING = `sha256:${"c".repeat(64)}`;
const COMMIT = "1".repeat(40);
/** What a later promotion puts on the old server. */
const NEWER = `sha256:${"d".repeat(64)}`;
const NEWER_COMMIT = "2".repeat(40);

/**
 * The move's app with prod promoted from staging, which follows main: prod's plan still names a
 * branch it followed once, its workflow runs on the default branch and takes only an image's
 * digest and tag, and staging's workflow built the images prod runs.
 */
async function promotedHarness(options: MoveHarnessOptions = {}): Promise<MoveHarness> {
  const h = await moveHarness(options);
  await writeArtifact(
    "plan",
    h.paths.files.plan,
    DeployPlanSchema.parse({
      ...h.plan,
      environment: { deploySource: { from: "promote", source: "staging" } },
      cicd: { ...h.plan.cicd, branch: "release" },
    }),
  );
  await writeArtifact(
    "plan",
    environmentPaths(h.paths, "staging").files.plan,
    inEnvironment(h.plan, "staging"),
  );
  h.github.promoted = new PromotedWorkflow("shop/prod");
  h.github.registry.build(RUNNING, { runId: 501, commit: COMMIT });
  h.github.registry.build(NEWER, { runId: 502, commit: NEWER_COMMIT });
  return h;
}

/** Puts `image` in the old server's app container, as a deploy there would. */
function runOnOld(h: MoveHarness, image: string): void {
  for (const container of h.hosts.docker(OLD_IPV4).containers.values()) {
    if (container.name === "shop-app-1") container.image = image;
  }
}

/** Nothing was asked, created, stored, run on a server or recorded. */
async function expectUntouched(h: MoveHarness): Promise<void> {
  const changes = h.events.filter((e) =>
    ["approval", "apply", "secret", "dispatch"].includes(e.type),
  );
  expect(changes).toEqual([]);
  expect(h.github.secrets.size).toBe(0);
  expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();
}

describe.skipIf(!findExecutable("git"))("moving an environment that takes only promotions", () => {
  it.each([
    {
      kind: "a promoted environment",
      open: () => promotedHarness(),
      first: { digest: RUNNING, tag: `${COMMIT}-staging` },
      image: `ghcr.io/acme/shop@${RUNNING}`,
    },
    {
      kind: "one that follows a branch",
      open: () => moveHarness(),
      first: undefined,
      image: BUILT_IMAGE,
    },
  ])("moves $kind from start to finish", async ({ open, first, image }) => {
    const h = await open();
    const moved = await run(h);
    expect(moved).toMatchObject({ step: "switched", done: true });
    const digest = image.slice(image.indexOf("@") + 1);
    expect(h.github.runs).toEqual([
      {
        workflowFile: "opscrew-deploy.yml",
        ref: "main",
        ...(first === undefined ? {} : { inputs: first }),
      },
      {
        workflowFile: "opscrew-deploy.yml",
        ref: "main",
        inputs: { ...first, digest, rollback: "false" },
      },
    ]);
    // The new server runs it, on the data of the old one, and takes the deploys from now on.
    const fresh = h.newServer.ipv4;
    expect(h.hosts.host(fresh)).toMatchObject({
      app: true,
      caddy: true,
      db: "orders before the move",
      image,
    });
    expect(h.github.secrets.get("OPSCREW_HOST")).toBe(fresh);
    expect(h.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);

    const finished = await finishRetarget(h.deps, { services: h.services, confirm: h.confirm });
    expect(finished.done).toBe(true);
    const plan = await readArtifact("plan", h.paths.files.plan);
    expect(plan.retarget).toBeUndefined();
    expect(plan.target.provider).toBe("digitalocean");
    expect(h.engine.state.servers.server_previous).toBeUndefined();
  });

  it("keeps the deploys paused around the promoted environment's run on the copied data", async () => {
    const h = await promotedHarness();
    const paused: boolean[] = [];
    const dispatch = h.github.dispatchWorkflow.bind(h.github);
    h.github.dispatchWorkflow = async (...args) => {
      paused.push(h.github.variables.has(DEPLOY_PAUSED_VARIABLE));
      return dispatch(...args);
    };
    await run(h);
    expect(paused).toEqual([false, false]);
    const actions = h.audit.entries.map((entry) => entry.action);
    const at = (action: string) =>
      actions.flatMap((each, i) => (each === `${action} the deploys of shop/prod` ? [i] : []));
    // The first copy's pause ends for the run only; the window has its own.
    expect(at("pause")).toHaveLength(3);
    expect(at("resume")).toHaveLength(3);
    const runs = actions.flatMap((each, i) => (each === "dispatch workflow" ? [i] : []));
    expect(at("pause")[0]).toBeLessThan(actions.indexOf("dump database"));
    expect(at("resume")[0]).toBeLessThan(runs[1] ?? -1);
    expect(at("pause")[1]).toBeGreaterThan(runs[1] ?? Infinity);
    expect(at("pause")[1]).toBeLessThan(at("resume")[1] ?? -1);
  });

  it("leaves no pause behind when the run on the copied data fails, and goes on when run again", async () => {
    const h = await promotedHarness();
    h.github.checkFromOutside = () => true;
    const wait = h.github.waitForWorkflowRun.bind(h.github);
    h.github.waitForWorkflowRun = async (owner, repo, options) => {
      const ended = await wait(owner, repo, options);
      return h.github.runs.length === 2 ? { ...ended, conclusion: "failure" } : ended;
    };
    const error = await caught(run(h));
    expect(error.message).toContain("while your app serves failed");
    expect(h.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect(h.hosts.host(h.newServer.ipv4).marker).toBe("waiting");
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
  });

  it.each([
    {
      why: "the app's container names no image by digest",
      spoil: (h: MoveHarness) => runOnOld(h, "shop:local"),
      says: "cannot tell which version of the app runs",
    },
    {
      why: "GitHub shows no build of the image",
      spoil: (h: MoveHarness) => h.github.registry.facts.clear(),
      says: "no SLSA build provenance",
    },
    {
      why: "a later build took the image's tag",
      spoil: (h: MoveHarness) => h.github.registry.tags.set(`${COMMIT}-staging`, NEWER),
      says: "not the one tagged with its build's commit",
    },
    {
      why: "the image is built for another processor than the new server's",
      spoil: (h: MoveHarness) =>
        h.github.registry.build(RUNNING, { runId: 501, commit: COMMIT, architecture: "arm64" }),
      says: "arm64",
    },
    {
      why: "the image is another repository's",
      spoil: (h: MoveHarness) => runOnOld(h, `ghcr.io/acme/other@${RUNNING}`),
      says: "ghcr.io/acme/other",
    },
  ])("stops before any change when $why", async ({ spoil, says }) => {
    const h = await promotedHarness();
    spoil(h);
    const error = await caught(run(h));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(says);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.message).not.toContain(OLD_IPV4);
    expect(error.hint).toContain("opscrew retarget");
    await expectUntouched(h);
  });

  it("checks the image again before it creates the server and before it stores the secrets", async () => {
    const h = await promotedHarness();
    crashAfter(h, "renamed");
    await expect(run(h)).rejects.toThrow("interrupted");
    runOnOld(h, "shop:local");
    expect((await caught(run(h))).message).toContain("cannot tell which version");
    expect(h.engine.state.servers.server).toBeUndefined();

    runOnOld(h, `ghcr.io/acme/shop@${RUNNING}`);
    crashAfter(h, "created");
    await expect(run(h)).rejects.toThrow("interrupted");
    runOnOld(h, "shop:local");
    expect((await caught(run(h))).message).toContain("cannot tell which version");
    expect(h.github.secrets.size).toBe(0);
    expect(h.github.runs).toEqual([]);

    // A promotion meanwhile: the new side gets the version the old one runs by then.
    runOnOld(h, `ghcr.io/acme/shop@${NEWER}`);
    expect(await run(h)).toMatchObject({ step: "switched", done: true });
    expect(h.github.runs[0]?.inputs).toEqual({ digest: NEWER, tag: `${NEWER_COMMIT}-staging` });
  });
});
