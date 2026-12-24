/**
 * A website joins a server OpsCrew created whose first app has none (spec 108, SC-1), from the
 * interview to provision and back: two project folders reach one fake server, as in
 * `from-ci.test.ts`, with the first app's folder and with its facts file alone, at every provider
 * OpsCrew creates servers at.
 */
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { CLOUD_TARGET_PROVIDER_IDS, type DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runInterview } from "../interview/run";
import { firstServer, SharedServer } from "../provision/__fixtures__/second-app";
import { botPlan, gamePlan } from "./__fixtures__/first-apps";
import {
  ANSWERS,
  designSecond,
  firstProject,
  joinServices,
  provisionSecond,
  secondProject,
} from "./__fixtures__/two-projects";
import { exportFacts } from "./facts";
import { joinPhase } from "./join";
import { joinRequest } from "./request";

/** Every file under `folder`, by its path: what a change there would show in. */
async function filesOf(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path] = await readFile(path, "utf8");
  }
  return files;
}

/** How the site reaches the first app: its folder on this computer, or the server's facts alone. */
type Way = "folder" | "facts";

/** The site `landing` joined to the server of the first app `plan`, designed and provisioned. */
async function joined(plan: DeployPlan, way: Way) {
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
      answers: { ...ANSWERS, "server.shares": first.deps.paths.root },
    });
  } else {
    const env = {
      ...second.deps.env,
      OPSCREW_SHARED_SERVER: JSON.stringify(await exportFacts(first.deps)),
    };
    await runInterview(
      { ...second.deps, env },
      { answers: { ...ANSWERS, "server.shares": "$OPSCREW_SHARED_SERVER" } },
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
