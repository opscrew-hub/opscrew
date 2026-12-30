/**
 * What `swarmStackState` and `swarmNetworks` read on a real Docker Swarm (#619, feature 113's T11326): Docker shows a service otherwise than
 * its tasks, though both have the same settings, so only a real one proves that the two are
 * compared rightly. The Swarm is one container of its own, never this computer's Docker.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { RemoteExec } from "@opscrew/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type SwarmServiceState,
  swarmNetworks,
  swarmServiceUses,
  swarmStackState,
} from "./swarm";

/** Each may show a service's and a task's settings its own way. */
const DOCKERS = [
  "docker:26-dind@sha256:dd43b430341a40d88f4f30edb03865daa9d6fa39c9b1da70f27e2a89cec3eae1",
  "docker:28-dind@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac",
  "docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c",
];
const ALPINE =
  "alpine:3.22@sha256:4b7ce07002c69e8f3d704a9c5d6fd3053be500b7f1c69fc0d80990c2ad8dd412";
const NAME = `opscrew-619-${randomBytes(4).toString("hex")}`;
const MINUTES = 60_000;

const SKIP = process.env.OPSCREW_DOCKER_TESTS !== "1";
if (SKIP) console.warn("Skipping a real Swarm's state: set OPSCREW_DOCKER_TESTS=1 to run it.");

const docker = (args: readonly string[], input = "") =>
  spawnSync("docker", args, { encoding: "utf8", input, timeout: 5 * MINUTES });

const manager: RemoteExec = {
  host: "203.0.113.10",
  async run(command, options) {
    const done = docker(
      ["exec", "--interactive", NAME, "sh", "-c", command],
      String(options?.input ?? ""),
    );
    return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
  },
};
const must = async (command: string, input?: string): Promise<string> => {
  const { exitCode, stdout, stderr } = await manager.run(
    command,
    input === undefined ? {} : { input },
  );
  if (exitCode !== 0) throw new Error(`${command}: ${stderr}`);
  return stdout.trim();
};

/** A service with all a stack file of OpsCrew's says, one with nothing, and one that runs once. */
const stack = (version: string, label = "") => `
services:
  web:
    image: ${ALPINE}
    command: ["sleep", "1000"]
    environment: { VERSION: "${version}" }
    cap_drop: ["ALL"]
    stop_grace_period: 1s
    healthcheck: { test: ["CMD", "true"], interval: 1s }
    networks: ["inner"]
    volumes: ["data:/data", "read:/read:ro"]
    deploy:
      replicas: 1${label}
      update_config: { order: stop-first }
      restart_policy: { condition: any, delay: 5s }
      resources: { limits: { memory: 32M } }
  plain:
    image: ${ALPINE}
    command: ["sleep", "1000"]
    stop_grace_period: 1s
  once:
    image: ${ALPINE}
    command: ["true"]
    environment: { OPSCREW_RUN: "${version}" }
    deploy:
      restart_policy: { condition: none, max_attempts: 1 }
networks:
  inner: { internal: true }
volumes:
  data: {}
  read: {}
`;

/** A stack whose networks say in each way whether they are encrypted, or don't say. */
const networks = (first: string) => `
version: "3.8"
services:
  web:
    image: ${ALPINE}
    command: ["sleep", "1000"]
    stop_grace_period: 1s
    networks: ["first", "named", "plain"]
networks:
  first: { driver: overlay${first} }
  named: { driver: overlay, driver_opts: { encrypted: "" } }
  plain: { driver: overlay, internal: true }
`;

describe.skipIf(SKIP).each(DOCKERS)("the state of a stack on a real Docker Swarm: %s", (dind) => {
  beforeAll(async () => {
    const started = docker([
      ...["run", "--detach", "--name", NAME, "--privileged", "--memory", "2g"],
      ...["--env", "DOCKER_TLS_CERTDIR=", dind],
    ]);
    if (started.status !== 0) throw new Error(started.stderr);
    for (let look = 0; (await manager.run("docker info")).exitCode !== 0; look += 1) {
      if (look > 60) throw new Error("Docker didn't start in the container.");
      await sleep(1_000);
    }
    await must("docker swarm init --advertise-addr 127.0.0.1");
  }, 5 * MINUTES);
  afterAll(() => {
    docker(["rm", "--force", "--volumes", NAME]);
  });

  /** Deploys `version` and answers the state once `ready` says so, or the last one with the specs. */
  async function deploy(version: string, ready: (state: SwarmServiceState[]) => boolean) {
    await must("docker stack deploy --detach=true --prune -c - test", stack(version));
    let state: SwarmServiceState[] = [];
    for (let look = 0; look < 45; look += 1) {
      state = (await swarmStackState(manager, "test")) ?? state;
      if (state.length === 3 && ready(state)) return state;
      await sleep(2_000);
    }
    const shown = await must(
      `for s in web plain once; do docker service inspect --format '{{json .Spec.TaskTemplate}}' test_$s; docker inspect --type task --format '{{json .Spec}}' $(docker service ps --quiet --no-trunc test_$s | head -n 1); done`,
    );
    throw new Error(`Not ready in time: ${JSON.stringify(state)}\n${shown}`);
  }
  const current = (state: SwarmServiceState[], name: string) =>
    state.find((service) => service.name === `test_${name}`)?.tasks.filter((task) => task.current);

  it("knows the tasks of the present settings from those before", {
    timeout: 10 * MINUTES,
  }, async () => {
    const done = (state: SwarmServiceState[]) =>
      ["web", "plain"].every((name) => current(state, name)?.[0]?.state === "running") &&
      current(state, "once")?.[0]?.state === "complete";
    const first = await deploy("1", done);
    expect(first.find(({ name }) => name === "test_once")).toMatchObject({ run: "1" });
    const ids = (state: SwarmServiceState[], name: string) =>
      current(state, name)?.map((task) => task.id);

    const next = await deploy(
      "2",
      (state) =>
        done(state) &&
        ids(state, "web")?.[0] !== ids(first, "web")?.[0] &&
        ids(state, "once")?.[0] !== ids(first, "once")?.[0],
    );
    // The version before is still listed, and isn't the present one.
    const webTasks = next.find(({ name }) => name === "test_web")?.tasks ?? [];
    expect(webTasks.find((task) => task.id === ids(first, "web")?.[0])?.current).toBe(false);
    expect(ids(next, "web")).toHaveLength(1);
    // What didn't change runs on.
    expect(ids(next, "plain")).toEqual(ids(first, "plain"));

    // A label of the service's own is read, and coming or going it restarts nothing.
    const web = async () =>
      (await swarmServiceUses(manager, "test")).find(({ name }) => name === "test_web");
    const used = { image: expect.stringContaining("alpine:3.22"), writes: ["test_data"] };
    expect(await web()).toMatchObject({ ...used, runs: true, labels: [] });
    const labelled = stack("2", '\n      labels: { opscrew.companion.new: "true" }');
    await must("docker stack deploy --detach=true --prune -c - test", labelled);
    expect(await web()).toMatchObject({ ...used, labels: ["opscrew.companion.new"] });
    await must("docker stack deploy --detach=true --prune -c - test", stack("2"));
    expect(await web()).toMatchObject({ ...used, labels: [] });
    await sleep(10_000);
    const after = (await swarmStackState(manager, "test")) ?? [];
    expect(ids(after, "web")).toEqual(ids(next, "web"));
    await must("docker service scale --detach test_web=0");
    expect(await web()).toMatchObject({ ...used, runs: false });
  });

  it("knows which of a stack's networks are encrypted, which a deploy never changes", {
    timeout: 5 * MINUTES,
  }, async () => {
    const deployNetworks = (first: string) =>
      must("docker stack deploy --detach=true --prune -c - nets", networks(first));
    const read = async () =>
      Object.fromEntries(
        (await swarmNetworks(manager, "nets")).map(({ name, encrypted }) => [name, encrypted]),
      );
    const made = { nets_first: true, nets_named: true, nets_plain: false };
    await deployNetworks(', driver_opts: { encrypted: "true" }');
    expect(await read()).toEqual(made);
    await deployNetworks("");
    expect(await read()).toEqual(made);
    expect(await swarmNetworks(manager, "no-such-stack")).toEqual([]);
  });
});
