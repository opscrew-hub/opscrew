import { type ApplyOptions, type HostFacts, HostFactsSchema } from "@opscrew/connector-ssh-host";
import { resolveProjectPaths } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { type ServerAddresses, updateServerAddresses } from "../shared/server-record";
import { stagingPlan } from "../snapshot/__fixtures__/world";
import {
  createTestPhaseDeps,
  freshFacts,
  ownPlan,
  sharedServerProject,
  testPlan,
} from "../testing";
import { networkServer, type VpnServices } from "./servers";

const HOST = "192.0.2.5";

type Privilege = HostFacts["privilege"];

/** `networkServer` for the app's server of `plan`, whose login has `privilege`; its calls. */
async function look(
  plan: DeployPlan,
  privilege: Privilege,
  record: Partial<ServerAddresses>,
  environment?: string,
) {
  const shared = plan.target.provider === "own" && plan.target.shares !== undefined;
  const deps = shared
    ? (await sharedServerProject()).deps
    : await createTestPhaseDeps(environment === undefined ? {} : { environment });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  if (environment !== undefined) {
    // Beside prod, or there is no environment to name.
    const prod = resolveProjectPaths(deps.paths.root, { env: {} }).files.plan;
    await writeArtifact("plan", prod, testPlan({ deployed: true }));
  }
  if (!shared) await updateServerAddresses(deps.paths, (now) => ({ ...now, ...record }));
  const inspected: { rootImage?: string }[] = [];
  const applied: ApplyOptions[] = [];
  const services: VpnServices = {
    remote: async (server) => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    }),
    host: {
      inspect: async (_remote, options) => {
        inspected.push(options);
        return HostFactsSchema.parse(freshFacts({ user: "ops", privilege }));
      },
      apply: async (_remote, _plan, options) => {
        applied.push(options);
        return { applied: [], skipped: [] };
      },
    },
  };
  return { server: networkServer(deps, plan, "app", services), inspected, applied, deps };
}

const own = { own: { host: HOST, port: 22, user: "ops", agent: true } };

describe("networkServer (#790)", () => {
  it("stops before any approval when your own server's login is root only through Docker", async () => {
    const t = await look(ownPlan({ deployed: true }), "docker", own);
    const error = await t.server.catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /^The login ops on server app becomes root only through Docker .* Nothing was changed\.$/,
      ),
      hint: expect.stringContaining("Give ops passwordless sudo again"),
    });
    expect((error as Error).message).not.toContain(HOST);
    expect(t.applied).toEqual([]);
  });

  it("names the command of the environment the server belongs to", async () => {
    const plan = stagingPlan([], { base: ownPlan({ deployed: true }) });
    const t = await look(plan, "docker", own, "staging");
    await expect(t.server).rejects.toMatchObject({
      hint: expect.stringContaining("(`opscrew interview --env staging` records the login)"),
    });
  });

  it.each([
    ["your own server with sudo", ownPlan({ deployed: true }), "sudo"],
    ["a server OpsCrew created", testPlan({ deployed: true }), "docker"],
    [
      "another app's server, as a second app",
      {
        ...ownPlan({ deployed: true }),
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          edge: "caddy",
          shares: { app: "shop", provider: "hetzner" },
        },
      },
      "docker",
    ],
  ] as [string, DeployPlan, Privilege][])(
    "inspects and changes %s with the root image",
    async (_where, plan, privilege) => {
      const record = plan.target.provider === "own" ? own : { deployment: { ipv4: HOST } };
      const t = await look(plan, privilege, record);
      const server = await t.server;
      await server.apply(server.remote, {} as never, {
        approvedHash: "0".repeat(64),
        command: "opscrew vpn add",
        verifyLogin: async () => true,
      });
      expect(t.inspected).toEqual([{ rootImage: IMAGES.caddy.ref }]);
      expect(t.applied.map((options) => options.rootImage)).toEqual([IMAGES.caddy.ref]);
    },
  );
});
