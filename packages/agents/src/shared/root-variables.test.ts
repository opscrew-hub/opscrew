import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import {
  createTestPhaseDeps,
  FakeEngine,
  hostKeyBlob,
  ownPlan,
  placeholderKey,
  portainerPlan,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { rootVariables } from "./root-variables";
import {
  recordCreatedServer,
  recordPortainerConnection,
  updateServerAddresses,
} from "./server-record";

const AGAIN = "opscrew rotate access-token";

describe("rootVariables", () => {
  it("gives an own server's root its recorded address", async () => {
    const deps = await createTestPhaseDeps();
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: SERVER_IPV4 },
    }));
    const env: Record<string, string | undefined> = { TF_ENCRYPTION: "kept" };
    const plan = ownPlan({ access: "public", deployed: true });
    await rootVariables(deps, plan, { engine: new FakeEngine(), env }, AGAIN);
    expect(env).toEqual({ TF_ENCRYPTION: "kept", TF_VAR_server_ipv4: SERVER_IPV4 });
  });

  it("gives a created own server's root its variables from the record (074 design 5)", async () => {
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    if (creator === undefined) throw new Error("no provider sets its servers up by host plans");
    const home = await mkdtemp(join(tmpdir(), "opscrew-root-variables-"));
    const key = await placeholderKey(home);
    const admin = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "admin-login")}`;
    await writeFile(`${key}.pub`, `${admin} me@laptop\n`);
    const deps = await createTestPhaseDeps();
    await recordCreatedServer(deps.paths, {
      address: "192.168.1.50/24",
      gateway: "192.168.1.1",
      keyPath: key,
      agent: false,
      reachable: false,
      serve: "tunnel",
    });
    const plan = createdPlan(ownPlan({ access: "tunnel", deployed: true }), {
      provider: creator.id as CloudProvider,
      serverType: creator.samples.serverType,
    });
    const env: Record<string, string | undefined> = { TF_ENCRYPTION: "kept" };
    await rootVariables(deps, plan, { engine: new FakeEngine(), env }, AGAIN);
    expect(env).toEqual({
      TF_ENCRYPTION: "kept",
      TF_VAR_created_address: "192.168.1.50/24",
      TF_VAR_created_gateway: "192.168.1.1",
      TF_VAR_admin_ssh_public_key: admin,
    });
  });

  it("gives a Portainer root the recorded Portainer's address, never this computer's", async () => {
    const deps = await createTestPhaseDeps();
    await recordPortainerConnection(deps.paths, {
      url: "https://portainer.example.com:9443",
      environmentId: 3,
      environmentName: "local",
    });
    const env: Record<string, string | undefined> = {
      TF_VAR_portainer_origin: "https://elsewhere.example.com",
    };
    const plan = portainerPlan({ redeploy: "cloudflare", deployed: true });
    await rootVariables(deps, plan, { engine: new FakeEngine(), env }, AGAIN);
    expect(env.TF_VAR_portainer_origin).toBe("https://portainer.example.com:9443");
  });

  it("stops when this computer has no record of the Portainer", async () => {
    const deps = await createTestPhaseDeps();
    const plan = portainerPlan({ redeploy: "cloudflare", deployed: true });
    const error = await rootVariables(
      deps,
      plan,
      { engine: new FakeEngine(), env: {} },
      AGAIN,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toMatch(
      /no record of how OpsCrew reaches your Portainer/,
    );
    expect((error as OpsCrewError).hint).toContain(`then run \`${AGAIN}\` again`);
  });

  it("sets nothing for a cloud server", async () => {
    const deps = await createTestPhaseDeps();
    const env: Record<string, string | undefined> = {};
    await rootVariables(
      deps,
      testPlan({ deployed: true }),
      { engine: new FakeEngine(), env },
      AGAIN,
    );
    expect(env).toEqual({});
  });
});
