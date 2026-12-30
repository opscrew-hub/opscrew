import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { rootMainFile } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { createTestPhaseDeps, freshFacts, ownPlan, testKeyMaker } from "../testing";
import { type DockerState, dockerShellOf } from "./__fixtures__/docker";
import { type GrantLeft, provisionKeys, remainingSteps } from "./remaining-steps";

const LEFT: GrantLeft = {
  device: "laptop",
  name: "store",
  use: "sign in to store",
  restart: "store (MySQL) with its new settings, so the app can't reach it for a moment",
};

/** What store must publish on the server's private address. */
const STORE = { service: "store", address: "10.200.4.1", port: 3306 };
/** The device's login as store's environment would hold it. */
const LOGIN = `laptop:read-only:${"ab".repeat(32)}`;

/** Server `app`, whose Docker answers `state`; none: it must not be read. */
function serverWith(state?: Partial<DockerState>) {
  const remote: RemoteExec =
    state === undefined
      ? {
          host: "app",
          run: async () => {
            throw new Error("no server should be read");
          },
        }
      : dockerShellOf("app", { containers: [], logins: [], ...state });
  return { name: "app", remote, facts: freshFacts({ user: "deploy", privilege: "docker" }) };
}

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
    expect(await remainingSteps(deps, plan, serverWith(), LEFT, "")).toBeUndefined();
  });

  it("lists every step to a service that isn't published yet, with the keys and the restart", async () => {
    const { deps, plan } = await project(false);
    const left = { ...LEFT, publishes: STORE };
    const text = (await remainingSteps(deps, plan, serverWith({}), left, " --env staging")) ?? "";
    expect(text.split("\n")).toEqual([
      "Left to do before device laptop can sign in to store:",
      `  1. Run \`opscrew provision --env staging\`: it opens the private network's port in the firewall (UDP 51820 on server app, still closed) and opens the pull request whose deploy publishes store on its server's private address. Keys it needs: ${provisionKeys(plan)}; and any other key your last provision used.`,
      "  2. Merge that pull request, which starts the deploy. It restarts store (MySQL) with its new settings, so the app can't reach it for a moment.",
      "  3. Turn device laptop's tunnel on.",
    ]);
  });

  it("names only the firewall while just its port is closed: nothing restarts", async () => {
    const { deps, plan } = await project(false);
    const text = (await remainingSteps(deps, plan, serverWith(), LEFT, "")) ?? "";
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
    const stored = await remainingSteps(
      deps,
      gitlab,
      serverWith({}),
      { ...LEFT, declared: LOGIN },
      "",
    );
    expect(stored).toContain("stores store's settings in GitLab");
    expect(stored).toContain("2. Run .gitlab-ci.yml in GitLab CI to deploy now");
    expect(stored).toContain("It restarts store (MySQL)");
    const opened = await remainingSteps(
      deps,
      gitlab,
      serverWith({}),
      { ...LEFT, publishes: STORE },
      "",
    );
    expect(opened).toContain("Merge that merge request");
    expect(opened).not.toContain("GitHub");
  });

  it("lists nothing once the server publishes the service and runs with the login", async () => {
    const { deps, plan } = await project(true);
    const left = { ...LEFT, publishes: STORE, declared: LOGIN };
    const steps = (state: Partial<DockerState>) =>
      remainingSteps(deps, plan, serverWith(state), left, "");
    const containers = ["store|10.200.4.1:3306->3306/tcp"];
    expect(await steps({ containers, logins: [LOGIN] })).toBeUndefined();
    // On the loopback alone it is not on the network.
    expect(await steps({ containers: ["store|127.0.0.1:3306->3306/tcp"] })).toContain(
      "publishes store",
    );
    const login = await steps({ containers });
    expect(login).toContain("stores store's settings in GitHub");
    expect(login).not.toContain("publishes store");
  });

  it("says so when the server can't be read, and still lists what it does know", async () => {
    const { deps, plan } = await project(true);
    const left = { ...LEFT, publishes: STORE };
    const unread =
      "OpsCrew could not read what server app runs, so it can't say whether store still needs a deploy before device laptop can sign in to store: run `opscrew status --env staging`, which names what the server doesn't publish yet.";
    expect(
      await remainingSteps(deps, plan, serverWith({ down: true }), left, " --env staging"),
    ).toBe(unread);
    const closed = await project(false);
    const text = await remainingSteps(
      closed.deps,
      closed.plan,
      serverWith({ down: true }),
      left,
      " --env staging",
    );
    expect(text).toContain("UDP 51820 on server app, still closed");
    expect(text?.endsWith(unread)).toBe(true);
  });

  // The command itself, by a real `sh` with a `docker` that answers like Docker.
  it.skipIf(process.platform === "win32")(
    "asks the server for the login without its environment ever leaving it",
    async () => {
      const { deps, plan } = await project(true);
      const outputs: string[] = [];
      const shell = (env: string[]): RemoteExec => ({
        host: "app",
        run: async (command, options) => {
          const docker = `docker() {\n  case "$1" in\n    ps) echo c1 ;;\n    inspect) printf '%s\\n' ${env.map((line) => `'${line}'`).join(" ")} ;;\n  esac\n}\n`;
          // The ports are read first; only the login's question has input.
          if (options?.input === undefined) return { exitCode: 0, stdout: "", stderr: "" };
          const ran = spawnSync("sh", ["-c", docker + command], {
            input: options.input,
            encoding: "utf8",
          });
          outputs.push(ran.stdout + ran.stderr);
          return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
        },
      });
      const ask = (env: string[]) =>
        remainingSteps(
          deps,
          plan,
          { ...serverWith(), remote: shell(env) },
          { ...LEFT, declared: LOGIN },
          "",
        );
      const other = `phone:read-only:${"cd".repeat(32)}`;
      expect(await ask(["PATH=/bin", `OPSCREW_ACL_USERS=${other}`, LOGIN])).toBeUndefined();
      expect(await ask(["PATH=/bin", `OPSCREW_ACL_USERS=${other}`])).toContain("stores store's");
      expect(outputs).toEqual(["yes\n", "no\n"]);
    },
  );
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
