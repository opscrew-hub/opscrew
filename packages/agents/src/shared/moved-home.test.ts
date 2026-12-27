/**
 * An app whose project folder OpsCrew moved after its keys were recorded (#641): every command finds
 * them in today's folder, and one that is missing is said before anything connects.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { legacyProjectIdFor, prepareProjectHome, projectHomeFolderId } from "@opscrew/core";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readLogs } from "../logs";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { checkProvider } from "../provision/credentials";
import { deploymentRenderContext } from "../provision/render";
import { readRunnerHost } from "../runners/machine";
import { fakeRuns } from "../snapshot/__fixtures__/world";
import { listSnapshots } from "../snapshot/list";
import { restoreSnapshot } from "../snapshot/restore";
import { takeSnapshot } from "../snapshot/take";
import { componentStatusReport } from "../status/run";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  ScriptedRunner,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { connectOwnServer, requireServerKey } from "./own-server";
import { serverLogin, serverRemote } from "./server-address";
import {
  readServerAddresses,
  recordServerAddress,
  serverAddressesFile,
  updateServerAddresses,
} from "./server-record";

const LOGIN = { host: OWN_IPV4, port: 22, user: "root", agent: false };

/**
 * A project deployed when its folder was `<checkout's name>-<hash>`: `plan`, and `server.json` as an
 * older OpsCrew wrote it, by full path; then OpsCrew moved the folder.
 */
async function movedProject(
  plan: DeployPlan,
  record: (former: string) => object = (former) => ({
    own: { ...LOGIN, keyPath: join(former, "deploy_key"), hostKey: ED25519_FINGERPRINT },
  }),
) {
  const root = await mkdtemp(join(tmpdir(), "opscrew-moved-"));
  const homeDir = join(root, ".home-opscrew");
  const former = join(homeDir, "projects", legacyProjectIdFor(root));
  await mkdir(former, { recursive: true });
  await writeFile(join(former, "deploy_key"), "a placeholder for the deploy key\n");
  await mkdir(join(root, ".opscrew"), { recursive: true });
  const written = `${JSON.stringify({ schemaVersion: 1, ...record(former) }, null, 2)}\n`;
  await writeFile(join(root, ".opscrew", "server.json"), written);
  prepareProjectHome(root, {
    env: { OPSCREW_HOME: homeDir },
    readGitRepo: () => ({
      commonDir: join(root, ".git"),
      originUrl: "https://github.com/acme/shop.git",
      worktrees: [root],
    }),
  });
  const server = ownRunner();
  const runner = new ScriptedRunner((command, args, options) =>
    command === "git" && args.includes("get-url")
      ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
      : server.run(command, args, options),
  );
  const deps = await createTestPhaseDeps({ root, runner });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  expect(deps.paths.projectHomeDir).not.toBe(former);
  return { deps, runner, former, written, plan };
}

/** The key file of every ssh call. */
function keysUsed(runner: ScriptedRunner): string[] {
  return runner.calls
    .filter((call) => call.command === "ssh")
    .map(({ args }) => args[args.indexOf("-i") + 1] ?? "");
}

/** An app `verify` saw running, so `status` reads its containers. */
const DEPLOYED = {
  lastApplyAt: "2026-10-14T11:00:00.000Z",
  firstDeployAt: "2026-10-14T11:20:00.000Z",
};

/** The app on a server OpsCrew created, its database on the user's own server `data`. */
const extraServerPlan = (): DeployPlan => ({
  ...networked(splitPlan({ data: "own" }), {
    data: { udpPortsInUse: [], wireguardInterfaces: [] },
  }).plan,
  deployment: DEPLOYED,
});

/** What a missing deploy key of the project's own is said to be, on `server`. */
const missingKey = (server: string) =>
  `The project's deploy key is not on this computer, so OpsCrew cannot log in to ${server}.`;

const services = { github: fakeRuns() };
const ID = "20261106T190000Z";

type Moved = Awaited<ReturnType<typeof movedProject>>;

/** The commands that log in to the user's own server, as the CLI runs them. */
const COMMANDS: [string, (moved: Moved) => Promise<unknown>][] = [
  ["logs", ({ deps, plan }) => readLogs(deps, plan, {})],
  ["snapshot list", ({ deps }) => listSnapshots(deps, { services })],
  ["snapshot", ({ deps }) => takeSnapshot(deps, { services })],
  ["restore", ({ deps }) => restoreSnapshot(deps, ID, { services })],
];

describe("the deploy key of a server the user owns, after its folder moved", () => {
  for (const [name, run] of COMMANDS) {
    it(`opscrew ${name} logs in with the key in today's folder`, async () => {
      const moved = await movedProject(ownPlan({ deployed: true }));
      // The fake server answers nothing useful: only the login is looked at.
      await run(moved).catch(() => undefined);
      const used = new Set(keysUsed(moved.runner));
      expect([...used]).toEqual([moved.deps.paths.files.deployKey]);
    });

    it(`opscrew ${name} says a missing key is missing, before it connects`, async () => {
      const moved = await movedProject(ownPlan({ deployed: true }));
      const { deployKey } = moved.deps.paths.files;
      await rm(deployKey);
      await expect(run(moved)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: missingKey("your server"),
        hint: `Copy the deploy key files from the computer that ran \`opscrew provision\` to ${deployKey} and ${deployKey}.pub, then try again.`,
      });
      expect(keysUsed(moved.runner)).toEqual([]);
    });
  }

  it("opscrew status says a missing key is missing, before it connects", async () => {
    const plan = { ...ownPlan({ deployed: true }), deployment: DEPLOYED };
    const moved = await movedProject(plan);
    await rm(moved.deps.paths.files.deployKey);
    const { lines } = await componentStatusReport(moved.deps, plan, {
      services: { github: null, deploys: null },
    });
    expect(lines.join("\n")).toContain(missingKey("your server"));
    expect(lines.join("\n")).not.toContain("opscrew interview");
    expect(keysUsed(moved.runner)).toEqual([]);
  });

  it("names the recovery copy's restore for an app that has one", async () => {
    const moved = await movedProject(ownPlan({ deployed: true }));
    const { deps } = moved;
    await rm(deps.paths.files.deployKey);
    const restore = { hint: expect.stringMatching(/^Run `opscrew secrets restore`.* Or copy the/) };
    await writeFile(join(deps.paths.artefactsDir, "secrets.sops.json"), "{}\n");
    await expect(listSnapshots(deps, { services })).rejects.toMatchObject(restore);
    await expect(connectOwnServer(deps)).rejects.toMatchObject({
      message: missingKey("your server"),
      ...restore,
    });
    // One in a folder of the user's, which the restore is given.
    await rm(join(deps.paths.artefactsDir, "secrets.sops.json"));
    const folder = await mkdtemp(join(tmpdir(), "opscrew-copies-"));
    const copy = join(folder, `${moved.plan.app.name}.sops.json`);
    await writeFile(join(deps.paths.stateDir, "secrets.json"), JSON.stringify({ folder }));
    await writeFile(copy, "{}\n");
    await expect(connectOwnServer(deps)).rejects.toMatchObject({
      hint: expect.stringContaining(`\`opscrew secrets restore --from "${copy}"\``),
    });
  });

  it("asks for the user's own key in the interview, with a recovery copy too", async () => {
    const mine = join(tmpdir(), "opscrew-elsewhere", "id_ed25519");
    const moved = await movedProject(ownPlan({ deployed: true }), () => ({
      own: { ...LOGIN, keyPath: mine, hostKey: ED25519_FINGERPRINT },
    }));
    await writeFile(join(moved.deps.paths.artefactsDir, "secrets.sops.json"), "{}\n");
    for (const run of [
      () => listSnapshots(moved.deps, { services }),
      () => connectOwnServer(moved.deps),
      () => checkProvider(moved.deps, "own", {}),
    ]) {
      await expect(run()).rejects.toMatchObject({
        message: `The SSH key ${mine} that OpsCrew should log in to your server with is not on this computer.`,
        hint: expect.stringMatching(/^Run `opscrew interview` again and give the path/),
      });
    }
  });

  it("lets the first provision of an app on another app's server make its deploy key", async () => {
    const shared = (joined: object) => (former: string) => ({
      own: {
        ...LOGIN,
        user: "deploy",
        keyPath: join(former, "deploy_key"),
        shares: { root: tmpdir(), environment: "prod" },
        ...joined,
      },
    });
    const first = await movedProject(ownPlan(), shared({}));
    await rm(first.deps.paths.files.deployKey);
    await checkProvider(first.deps, "own", {});
    // Once its key is on the server, it is needed here.
    const joined = await movedProject(
      ownPlan({ deployed: true }),
      shared({ joined: true, hostKey: ED25519_FINGERPRINT }),
    );
    await rm(joined.deps.paths.files.deployKey);
    await expect(checkProvider(joined.deps, "own", {})).rejects.toMatchObject({
      message: missingKey("your server"),
    });
  });

  it("opscrew status reads an extra server with the key in today's folder", async () => {
    const plan = extraServerPlan();
    const moved = await movedProject(plan, (former) => ({
      deployment: { ipv4: SERVER_IPV4 },
      servers: { data: { ipv4: OWN_IPV4 } },
      ownServers: {
        data: {
          ...LOGIN,
          keyPath: join(former, "deploy_key"),
          hostKey: ED25519_FINGERPRINT,
        },
      },
    }));
    await componentStatusReport(moved.deps, plan).catch(() => undefined);
    const toData = moved.runner.calls.filter((call) => call.args.includes(`root@${OWN_IPV4}`));
    expect(toData.length).toBeGreaterThan(0);
    for (const { args } of toData) expect(args).toContain(moved.deps.paths.files.deployKey);
  });

  it("names an extra server, and a server OpsCrew created, whose key is missing", async () => {
    const plan = extraServerPlan();
    const moved = await movedProject(plan, (former) => ({
      deployment: { ipv4: SERVER_IPV4 },
      servers: { data: { ipv4: OWN_IPV4 } },
      ownServers: { data: { ...LOGIN, keyPath: join(former, "deploy_key") } },
    }));
    const { deps } = moved;
    await rm(deps.paths.files.deployKey);
    await expect(serverRemote(deps, plan, "data")).rejects.toMatchObject({
      message: missingKey("server data"),
      hint: expect.stringContaining(deps.paths.files.deployKey),
    });
    // The user's own key there: how to give it again.
    const mine = { agent: false, keyPath: join(tmpdir(), "opscrew-elsewhere", "id_ed25519") };
    await expect(requireServerKey(mine, deps, "data")).rejects.toMatchObject({
      message: expect.stringContaining("log in to server data with is not on this computer"),
      hint: expect.stringContaining("ownServers.data"),
    });
    await expect(serverRemote(deps, plan, "app")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The project's deploy key is not on this computer, so OpsCrew cannot log in to the app's server. Nothing was changed.",
      hint: expect.stringContaining(deps.paths.files.deployKey),
    });
    expect(keysUsed(moved.runner)).toEqual([]);
    await requireServerKey({ agent: true }, deps, "data");
  });

  it("logs and snapshot list say so for a server OpsCrew created too", async () => {
    const plan = testPlan({ deployed: true });
    for (const run of [COMMANDS[0], COMMANDS[1]]) {
      const moved = await movedProject(plan, () => ({}));
      await recordServerAddress(moved.deps.paths, { ipv4: SERVER_IPV4 });
      await rm(moved.deps.paths.files.deployKey);
      await expect(run?.[1](moved)).rejects.toMatchObject({
        message: expect.stringContaining("The project's deploy key is not on this computer"),
      });
      expect(keysUsed(moved.runner)).toEqual([]);
    }
  });
});

describe("the records of a project whose folder moved", () => {
  it("reads every key of the project's own in today's folder, and changes no file", async () => {
    const mine = "~/.ssh/id_ed25519";
    const moved = await movedProject(ownPlan({ deployed: true }), (former) => {
      const keyPath = join(former, "deploy_key");
      return {
        retarget: { fromOwn: { ...LOGIN, keyPath } },
        own: { ...LOGIN, keyPath },
        created: { address: "dhcp", keyPath, agent: false, reachable: true, serve: "tunnel" },
        adopted: { serverId: "42", keyPath, agent: false, serve: "tunnel" },
        ownServers: { data: { ...LOGIN, keyPath }, mail: { ...LOGIN, keyPath: mine } },
      };
    });
    const { paths } = moved.deps;
    const record = await readServerAddresses(paths);
    const today = paths.files.deployKey;
    expect([
      record.own?.keyPath,
      record.retarget?.fromOwn?.keyPath,
      record.created?.keyPath,
      record.adopted?.keyPath,
      record.ownServers?.data?.keyPath,
    ]).toEqual([today, today, today, today, today]);
    expect(record.ownServers?.mail?.keyPath).toBe(mine);
    expect(await readFile(serverAddressesFile(paths), "utf8")).toBe(moved.written);
  });

  it("keeps the user's own key elsewhere, and records the project's from its folder once it saves", async () => {
    const outside = join(tmpdir(), "opscrew-elsewhere", "id_ed25519");
    const moved = await movedProject(ownPlan({ deployed: true }), (former) => ({
      own: { ...LOGIN, keyPath: join(former, "deploy_key") },
      ownServers: { data: { ...LOGIN, keyPath: outside } },
    }));
    const { paths } = moved.deps;
    const returned = await updateServerAddresses(paths, (current) => ({
      ...current,
      deployment: { ipv4: OWN_IPV4 },
    }));
    expect(returned.own?.keyPath).toBe(paths.files.deployKey);
    const text = JSON.parse(await readFile(serverAddressesFile(paths), "utf8"));
    expect(text.own.keyPath).toBe("~/.opscrew/this-project/deploy_key");
    expect(text.ownServers.data.keyPath).toBe(outside);
    // The record reads the same, and the login uses the resolved file.
    expect((await readServerAddresses(paths)).own?.keyPath).toBe(paths.files.deployKey);
    const login = await serverLogin(moved.deps, moved.plan, "app");
    expect(login.keyFile).toBe(paths.files.deployKey);
  });

  it("reads a runner machine's key in today's folder", async () => {
    const moved = await movedProject(ownPlan({ deployed: true }));
    const { paths } = moved.deps;
    const folder = join(paths.projectHomeDir, "runner-hosts");
    await mkdir(folder, { recursive: true });
    const login = { ...LOGIN, keyPath: join(moved.former, "deploy_key") };
    const record = {
      schemaVersion: 1,
      name: "home",
      login,
      arch: "amd64",
      docker: true,
      environments: [],
    };
    await writeFile(join(folder, "home.json"), JSON.stringify(record));
    expect((await readRunnerHost(paths, "home"))?.login.keyPath).toBe(paths.files.deployKey);
  });
});

describe("the runbook of a project whose folder moved", () => {
  const folderOf = async (deps: Moved["deps"], plan: DeployPlan) =>
    (
      await deploymentRenderContext(deps, {
        plan,
        requirements: undefined,
        github: { owner: "acme", repo: "shop" },
        deployPublicKey: "ssh-ed25519 a-placeholder",
        cloudflare: undefined,
        recordsOnly: true,
      })
    ).projectId;

  it("names today's folder, and the project's id for one that never moved", async () => {
    const { deps, plan } = await movedProject(ownPlan({ deployed: true }));
    expect(deps.paths.projectId).not.toBe(projectHomeFolderId(deps.paths));
    expect(await folderOf(deps, plan)).toBe(projectHomeFolderId(deps.paths));
    const still = await createTestPhaseDeps();
    expect(await folderOf(still, plan)).toBe(still.paths.projectId);
  });
});
