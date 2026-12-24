/**
 * A website joins a server OpsCrew created whose first app has none (spec 108, SC-1), from the
 * interview to provision and back: two project folders reach one fake server, as in
 * `from-ci.test.ts`, with the first app's folder and with its facts file alone, at every provider
 * OpsCrew creates servers at.
 */
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { CLOUD_TARGET_PROVIDER_IDS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy/run";
import type { InterviewAnswers } from "../interview/questions";
import { runInterview } from "../interview/run";
import { firstServer, SharedServer } from "../provision/__fixtures__/second-app";
import { botPlan, gamePlan } from "./__fixtures__/first-apps";
import {
  ANSWERS,
  applyFirst,
  designFirst,
  designSecond,
  destroyServices,
  firstProject,
  joinServices,
  provisionSecond,
  secondProject,
} from "./__fixtures__/two-projects";
import { exportFacts } from "./facts";
import { joinPhase } from "./join";
import { joinRequest } from "./request";

/**
 * Every file under `folder`, by its path: what a change there would show in. The host plans its own
 * commands saved (the join's) are left out.
 */
async function filesOf(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (basename(entry.parentPath) === "plans") continue;
    const path = join(entry.parentPath, entry.name);
    files[path] = await readFile(path, "utf8");
  }
  return files;
}

/** How the site reaches the first app: its folder on this computer, or the server's facts alone. */
type Way = "folder" | "facts";

/**
 * The site `landing` joined to the server of the first app `plan`, designed and provisioned; `more`
 * are its interview's other answers.
 */
async function joined(plan: DeployPlan, way: Way, more: InterviewAnswers = {}) {
  const answers = { ...ANSWERS, ...more };
  const server = new SharedServer(firstServer());
  const first = await firstProject(plan);
  const before = await filesOf(first.deps.paths.root);
  const home =
    way === "folder"
      ? first.deps.paths.homeDir
      : await mkdtemp(join(tmpdir(), "opscrew-landing-home-"));
  const second = await secondProject(server, home, { publicPorts: false });
  if (way === "folder") {
    await runInterview(second.deps, {
      answers: { ...answers, "server.shares": first.deps.paths.root },
    });
  } else {
    const env = {
      ...second.deps.env,
      OPSCREW_SHARED_SERVER: JSON.stringify(await exportFacts(first.deps)),
    };
    await runInterview(
      { ...second.deps, env },
      { answers: { ...answers, "server.shares": "$OPSCREW_SHARED_SERVER" } },
    );
    const services = joinServices(server);
    const request = await joinRequest(second.deps);
    first.typed.hash = (await joinPhase(first.deps, request, { planOnly: true, services })).hash;
    await joinPhase(first.deps, request, { services });
  }
  const { plan: site } = await designSecond(second, server);
  await provisionSecond(second);
  const record = server.facts.apps.find((app) => app.name === "landing")?.record;
  // Nothing of the first app's project changed: only its own design does that.
  expect(await filesOf(first.deps.paths.root)).toEqual(before);
  return { server, first, second, site, record };
}

/** The first apps a site joins, and whether the site there is served behind Cloudflare's proxy. */
const FIRST_APPS: readonly { what: string; plan: () => DeployPlan; proxied: boolean }[] = [
  { what: "a bot or a worker", plan: () => botPlan(), proxied: true },
  { what: "a Docker game", plan: () => botPlan("shop", [25565]), proxied: false },
  { what: "a native game", plan: () => gamePlan(), proxied: false },
];

describe.skipIf(!findExecutable("git"))(
  "a website joins a server whose first app has none (108, SC-1)",
  () => {
    describe.each(FIRST_APPS)("beside $what", ({ plan, proxied }) => {
      it.each<Way>(["folder", "facts"])("from the first app's %s", async (way) => {
        const { server, second, site, record } = await joined(plan(), way);
        expect(site.dns).toMatchObject({ domain: "landing.example.com", proxied });
        expect(site.target).toMatchObject({ shares: { app: "shop", provider: "hetzner" } });
        expect(record).toMatchObject({
          state: "active",
          access: proxied ? "web-filter" : "public",
          hostnames: ["landing.example.com"],
          shares: { app: "shop" },
        });
        expect(record?.web).toBeUndefined();
        // Only the site's own steps ran, and none of the server's firewall or edge is OpsCrew's
        // host plan's there: they came with the server.
        const ids = server.applies.flatMap(({ plan: { steps } }) =>
          steps.filter((step) => step.state === "change").map((step) => step.id),
        );
        expect(ids).not.toContain("ufw");
        expect(ids).not.toContain("web-filter");
        const said = second.deps.reporter.text();
        if (proxied) expect(said).not.toContain("served with DNS only");
        else expect(said).toContain(`This site is served with DNS only: "shop" has public ports`);
      });
    });

    it("behind Cloudflare beside a bot: the first app's step is named, taken once, and undone after it left (FR-10804, FR-10805, FR-10807)", async () => {
      const { server, first, second } = await joined(botPlan(), "folder");
      const provisioned = second.deps.reporter.text();
      expect(provisioned).toContain(
        `Next: in the folder of "shop" (${first.deps.paths.root}), run \`opscrew design\`, then \`opscrew provision\`: its plan then has target.sharedWeb: cloudflare, and the firewall lets only Cloudflare's addresses reach ports 80 and 443. Take this step before this site's first deploy.`,
      );
      expect((await designFirst(first, server)).target).toMatchObject({ sharedWeb: "cloudflare" });

      /** What the site's own provision says now. */
      const provisionAgain = async () => {
        const said = second.deps.reporter.lines.length;
        await provisionSecond(second);
        const lines = second.deps.reporter.lines.slice(said).map((line) => line.message);
        return lines.join("\n");
      };
      // Designed there and not provisioned: the firewall is still open to everyone.
      expect(await provisionAgain()).toContain(
        `Next: in the folder of "shop" (${first.deps.paths.root}), run \`opscrew provision\`: its plan already has target.sharedWeb: cloudflare`,
      );
      // Once it is, provision names it no more.
      await applyFirst(first);
      expect(await provisionAgain()).not.toContain("target.sharedWeb");

      second.engine.changes = [];
      await runDestroy(second.deps, {
        services: destroyServices(second),
        confirm: async () => true,
      });
      expect(second.deps.reporter.text()).toContain(
        `The plan of "shop" still lets only Cloudflare's addresses reach ports 80 and 443 (target.sharedWeb), which no website there needs now.`,
      );
      expect((await designFirst(first, server)).target).not.toHaveProperty("sharedWeb");
    });

    it.each<Way>(["folder", "facts"])(
      "with DNS only beside a bot whose firewall an earlier site left at Cloudflare's addresses, from its %s (FR-10807)",
      async (way) => {
        const bot = botPlan();
        const left = DeployPlanSchema.parse({
          ...bot,
          target: { ...bot.target, sharedWeb: "cloudflare" },
          deployment: { ...bot.deployment, webPortsOpenTo: "cloudflare" },
        });
        const { server, first, second, record } = await joined(left, way, { dnsProvider: "other" });
        expect(record).toMatchObject({ access: "public" });
        const step =
          "run `opscrew design`, then `opscrew provision`: its plan then has no target.sharedWeb, and the firewall lets everyone reach ports 80 and 443";
        const where =
          way === "folder" ? `folder of "shop" (${first.deps.paths.root})` : 'project of "shop"';
        const said = second.deps.reporter.text();
        expect(said).toContain(
          `Next: in the ${where}, ${step}. Take this step before this site's first deploy. Until then, this site can't be reached.`,
        );
        expect(said).toContain(`Once this app is provisioned, in the project of "shop", ${step}.`);
        // The step works: the first app's design drops the field beside this site.
        expect((await designFirst(first, server)).target).not.toHaveProperty("sharedWeb");
      },
    );

    it.each(CLOUD_TARGET_PROVIDER_IDS)("at %s: a bot's from its folder", async (provider) => {
      const { site, record } = await joined(botPlan("shop", [], provider), "folder");
      expect(site.target).toMatchObject({ shares: { app: "shop", provider } });
      expect(record).toMatchObject({ state: "active", access: "web-filter" });
    });

    it.each(CLOUD_TARGET_PROVIDER_IDS)(
      "at %s: a native game's from its facts",
      async (provider) => {
        const { site, record } = await joined(gamePlan("shop", provider), "facts");
        expect(site.target).toMatchObject({ shares: { app: "shop", provider } });
        expect(record).toMatchObject({ state: "active", access: "public" });
      },
    );
  },
);
