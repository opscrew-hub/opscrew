import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import type { CommandResult } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { hostPlanFile, keepServerSetup, updateServerAddresses, writeKnownHost } from "../shared";
import { createTestPhaseDeps, HOST_KEY, ScriptedRunner, testKeyMaker, testPlan } from "../testing";
import { confirmedContainers, confirmedServices, moveShell, runningServices } from "./shells";

const DATA_IPV4 = "203.0.113.20";

/**
 * A split plan with public SSH closed, whose extra server `data` is the user's own: its router
 * forwards the public port 2222 to sshd's 22, as its last setup found. Its host key is pinned at
 * its public address; `thisDevice` makes this computer a device on the network.
 */
async function closedWorld(runner: ScriptedRunner, thisDevice?: string) {
  const base = splitPlan({ data: "own" });
  const { network } = allocateNetwork(
    base,
    { data: { udpPortsInUse: [], wireguardInterfaces: [] } },
    testKeyMaker(),
  );
  const plan = withNetwork(base, { ...network, publicSsh: false });
  const prefix = network.range.split(".").slice(0, 3).join(".");
  const deps = await createTestPhaseDeps({ runner });
  await updateServerAddresses(deps.paths, () => ({
    schemaVersion: 1,
    deployment: { ipv4: "203.0.113.10" },
    servers: { data: { ipv4: DATA_IPV4 } },
    ownServers: { data: { host: DATA_IPV4, port: 2222, user: "admin", agent: true } },
    ...(thisDevice !== undefined ? { thisDevice } : {}),
  }));
  const [type = "", key = ""] = HOST_KEY.split(" ");
  await writeKnownHost(deps.paths.files.knownHosts, `[${DATA_IPV4}]:2222`, [{ type, key }]);
  const setup: HostPlan = {
    schemaVersion: 1,
    purpose: "setup",
    app: plan.app.name,
    steps: [
      {
        id: "ufw",
        title: "Firewall",
        state: "in-place",
        scope: "shared",
        params: { sshPorts: "22" },
      },
    ],
    findings: [],
  };
  await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
  await writeFile(deps.paths.files.deployKey, "the deploy key");
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  await writeFile(hostPlanFile(deps.paths, hostPlanHash(setup)), JSON.stringify(setup));
  await keepServerSetup(deps, "data", hostPlanHash(setup));
  return { plan, deps, prefix };
}

describe("moveShell", () => {
  it("reaches deploy on an own server at its private address and sshd's port once public SSH is closed", async () => {
    const runner = new ScriptedRunner();
    const { plan, deps, prefix } = await closedWorld(runner);
    const shell = await moveShell(deps, plan, {}, "data");
    await shell.remote.run("true");
    const args = runner.calls.at(-1)?.args ?? [];
    expect(args).toContain(`deploy@${prefix}.2`);
    expect(args[args.indexOf("-p") + 1]).toBe("22");
    expect(args[args.indexOf("-i") + 1]).toBe(deps.paths.files.deployKey);
    // The copy of a dump (`scp -3`) goes to the same address and port.
    expect(shell.remote.host).toBe(`${prefix}.2`);
    expect(shell.port).toBe(22);
  });

  it("says this computer's tunnel looks down when the server does not answer over it", async () => {
    const offline = new ScriptedRunner(() => ({
      exitCode: 255,
      stdout: "",
      stderr: "ssh: connect to host 10.200.0.2 port 22: Connection timed out\r\n",
    }));
    const { plan, deps } = await closedWorld(offline, "laptop");
    const shell = await moveShell(deps, plan, {}, "data");
    await expect(shell.remote.run("true")).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("this computer's tunnel (device laptop) looks down"),
    });
  });
});

describe("confirmedServices", () => {
  const plan = testPlan();
  const answering = (result: Partial<CommandResult>) => ({
    name: "data",
    port: 22,
    remote: {
      host: DATA_IPV4,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "", ...result }),
    },
  });

  it("names each service once, and none only when Docker says so", async () => {
    const both = answering({ stdout: "app\ncache\napp\r\ncache\n" });
    expect(await confirmedServices(both, plan, "opscrew retarget")).toEqual(["app", "cache"]);
    expect(await confirmedServices(answering({}), plan, "opscrew retarget")).toEqual([]);
  });

  it("reads each container's image where Docker names it", async () => {
    const both = answering({ stdout: "app\napp|ghcr.io/acme/shop@sha256:1\n" });
    expect(await confirmedContainers(both, plan, "opscrew retarget")).toEqual([
      { service: "app" },
      { service: "app", image: "ghcr.io/acme/shop@sha256:1" },
    ]);
  });

  it.each([{ exitCode: 255 }, { exitCode: 0, timedOut: true }])(
    "stops when the server does not answer (%o)",
    async (result) => {
      await expect(
        confirmedServices(answering(result), plan, "opscrew retarget --env prod"),
      ).rejects.toMatchObject({
        code: "COMMAND_FAILED",
        message: "OpsCrew could not reach server data over SSH to see what runs there.",
        hint: "Check that it is on and reachable, then run `opscrew retarget --env prod` again.",
      });
    },
  );

  it("stops when Docker answers with an error, which runningServices reads as nothing", async () => {
    const failing = answering({ exitCode: 1, stdout: "app\n" });
    await expect(confirmedServices(failing, plan, "opscrew retarget")).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message:
        "OpsCrew could not see what of shop runs on server data: Docker there answered with an error (exit code 1), so OpsCrew goes no further.",
      hint: "On server data, run `docker ps` and, in /srv/apps/shop, `docker compose ps` as deploy to see why, fix that, then run `opscrew retarget` again.",
    });
    expect(await runningServices(failing, plan)).toEqual([]);
  });

  // The command itself, in a real shell with a stand-in `docker`.
  describe.skipIf(process.platform === "win32")("on the server", () => {
    async function onServer(o: { compose?: string; ps: string; file: boolean; folder?: boolean }) {
      const root = await mkdtemp(join(tmpdir(), "opscrew-shells-"));
      try {
        const dir = join(root, "shop");
        if (o.folder !== false) await mkdir(dir);
        if (o.file) await writeFile(join(dir, "compose.yaml"), "services: {}\n");
        await writeFile(
          join(root, "docker"),
          `#!/bin/sh\nif [ "$1" = compose ]; then ${o.compose ?? "echo 'no compose' >&2; exit 9"}; else ${o.ps}; fi\n`,
        );
        await chmod(join(root, "docker"), 0o755);
        const shell = {
          name: "data",
          port: 22,
          remote: {
            host: DATA_IPV4,
            run: (command: string) =>
              new Promise<CommandResult>((resolve) => {
                execFile(
                  "sh",
                  ["-c", command.replaceAll("/srv/apps/shop", dir)],
                  { env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` } },
                  (error, stdout, stderr) =>
                    resolve({ exitCode: error === null ? 0 : Number(error.code), stdout, stderr }),
                );
              }),
          },
        };
        return await confirmedServices(shell, plan, "opscrew retarget");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }

    it("counts nothing where the app's folder or its compose file isn't there", async () => {
      expect(await onServer({ folder: false, file: false, ps: "exit 0" })).toEqual([]);
      expect(await onServer({ file: false, ps: "exit 0" })).toEqual([]);
    });

    it("finds containers a folder without its compose file hides", async () => {
      expect(await onServer({ file: false, ps: "echo app" })).toEqual(["app"]);
      expect(await onServer({ folder: false, file: false, ps: "echo app" })).toEqual(["app"]);
    });

    it("joins both answers, and stops when either is an error", async () => {
      expect(await onServer({ file: true, compose: "echo app", ps: "echo worker" })).toEqual([
        "app",
        "worker",
      ]);
      const stop = { code: "COMMAND_FAILED", message: expect.stringContaining("could not see") };
      await expect(
        onServer({ file: true, compose: "echo app; exit 1", ps: "exit 0" }),
      ).rejects.toMatchObject(stop);
      await expect(onServer({ file: true, compose: "exit 0", ps: "exit 1" })).rejects.toMatchObject(
        stop,
      );
      await expect(onServer({ file: false, ps: "exit 1" })).rejects.toMatchObject(stop);
    });
  });
});
