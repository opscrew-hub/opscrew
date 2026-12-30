import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { rootMainFile } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { createTestPhaseDeps, ownPlan, testKeyMaker } from "../testing";
import { type GrantLeft, provisionKeys, remainingSteps } from "./remaining-steps";

const LEFT: GrantLeft = {
  device: "laptop",
  name: "store",
  use: "sign in to store",
  restart: "store (MySQL) with its new settings, so the app can't reach it for a moment",
  publishing: false,
};

const SERVER = {
  name: "app",
  remote: {
    host: "app",
    run: async () => {
      throw new Error("no server should be read");
    },
  } as RemoteExec,
};

/** The split plan on its network, and a checkout whose `main.tf` opens the port or not. */
async function project(open: boolean) {
  const split = splitPlan();
  const plan = withNetwork(split, allocateNetwork(split, {}, testKeyMaker()).network);
  const deps = await createTestPhaseDeps();
  const main = join(deps.paths.root, rootMainFile(plan));
  await mkdir(dirname(main), { recursive: true });
  const port = open ? "  wireguard_port = 51820\n" : "";
  await writeFile(main, `module "server" {\n${port}}\n\nmodule "server_data" {\n}\n`);
  return { deps, plan };
}

describe("remainingSteps (#750)", () => {
  it("says nothing when the host plans did it all", async () => {
    const { deps, plan } = await project(true);
    expect(await remainingSteps(deps, plan, SERVER, LEFT, "")).toBeUndefined();
  });

  it("lists every step to a service that isn't published yet, with the keys and the restart", async () => {
    const { deps, plan } = await project(false);
    const left = { ...LEFT, publishing: true };
    const text = (await remainingSteps(deps, plan, SERVER, left, " --env staging")) ?? "";
    expect(text.split("\n")).toEqual([
      "Left to do before device laptop can sign in to store:",
      `  1. Run \`opscrew provision --env staging\`: it opens the private network's port in the firewall (UDP 51820 on server app, still closed) and opens the pull request whose deploy publishes store on its server's private address. Keys it needs: ${provisionKeys(plan)}; and any other key your last provision used.`,
      "  2. Merge that pull request, which starts the deploy. It restarts store (MySQL) with its new settings, so the app can't reach it for a moment.",
      "  3. Turn device laptop's tunnel on.",
    ]);
  });

  it("names only the firewall while just its port is closed: nothing restarts", async () => {
    const { deps, plan } = await project(false);
    const text = (await remainingSteps(deps, plan, SERVER, LEFT, "")) ?? "";
    expect(text).toContain("UDP 51820 on server app");
    expect(text).not.toContain("restarts");
    expect(text.split("\n")).toHaveLength(3);
  });

  it("uses the Git host's own words, for a login that goes with the next deploy", async () => {
    const { deps, plan } = await project(true);
    const gitlab = {
      ...plan,
      cicd: { ...plan.cicd, provider: "gitlab-ci", workflowPath: ".gitlab-ci.yml" },
    } as DeployPlan;
    const stored = await remainingSteps(deps, gitlab, SERVER, { ...LEFT, settings: true }, "");
    expect(stored).toContain("stores store's settings in GitLab");
    expect(stored).toContain("2. Run .gitlab-ci.yml in GitLab CI to deploy now");
    expect(stored).toContain("It restarts store (MySQL)");
    const opened = await remainingSteps(deps, gitlab, SERVER, { ...LEFT, publishing: true }, "");
    expect(opened).toContain("Merge that merge request");
    expect(opened).not.toContain("GitHub");
  });
});

describe("provisionKeys", () => {
  it("names each provider's variables, all of a set, and none for a server of the user's own", () => {
    const plan = splitPlan();
    const manual = { ...plan, dns: { ...plan.dns, provider: "none", proxied: false } };
    const at = (provider: string) =>
      provisionKeys({
        ...manual,
        servers: [],
        target: { ...plan.target, provider },
      } as unknown as DeployPlan);
    expect(at("hetzner")).toMatch(/^Hetzner Cloud: HCLOUD_TOKEN; GitHub: .*, or `gh` signed in$/);
    // Contabo needs the whole set.
    expect(at("contabo")).toMatch(/^Contabo: \w+, .* and \w+; GitHub: /);
    const own = ownPlan({ access: "public", deployed: true });
    expect(
      provisionKeys({
        ...own,
        dns: { ...own.dns, provider: "none", proxied: false },
      } as DeployPlan),
    ).toMatch(/^GitHub: /);
    const cloudflare = { ...plan, dns: { ...plan.dns, provider: "cloudflare" } } as DeployPlan;
    expect(provisionKeys(cloudflare)).toContain("Cloudflare: CLOUDFLARE_API_TOKEN");
  });
});
