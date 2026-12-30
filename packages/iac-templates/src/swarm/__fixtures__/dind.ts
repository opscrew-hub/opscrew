/**
 * A real, throwaway Docker Swarm for the container tests, each node a Docker of its own in a
 * container of this computer's Docker (never this Docker's own Swarm), and a small web app that
 * answers with its container's id. Tests only.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { DeployPlan } from "@opscrew/plan-schema";
import { docker } from "../../__fixtures__/docker";
import { testContext } from "../../__fixtures__/plans";
import { IMAGES } from "../../pins";
import { renderSwarmStack, swarmStackEnvKeys } from "../index";

export const MINUTES = 60_000;

/** The app's image on every node, which {@link DindSwarm.buildApp} makes. */
export const APP_IMAGE = "opscrew-test-app:1";
/** What the stack is rendered with, as a deploy's; {@link APP_IMAGE} takes its place. */
const PUSHED_IMAGE = `ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`;

/**
 * Names its container in `x-task` at once, then holds the answer for `?hold=<ms>`. On SIGTERM it
 * takes no new connection, finishes what it is answering and ends, as an app should.
 */
const APP = `import http from "node:http";
import os from "node:os";
let ending = false;
const server = http.createServer((req, res) => {
  const hold = Number(new URL(req.url, "http://app").searchParams.get("hold") ?? 0);
  res.writeHead(200, { "x-task": os.hostname(), ...(ending ? { connection: "close" } : {}) });
  res.flushHeaders();
  setTimeout(() => res.end(os.hostname() + "\\n"), hold);
});
process.on("SIGTERM", () => {
  ending = true;
  server.close(() => process.exit(0));
});
server.listen(Number(process.env.PORT ?? 3000));
`;

/** What the {@link LOAD} client is told. */
export interface Load {
  url: string;
  /** The `Host` header. */
  host?: string;
  /** How many ask at once. */
  workers: number;
  /** For how long each asks again, a new connection each time; once each when absent. */
  seconds?: number;
  /** How long the app holds each answer, in ms. */
  hold: number;
}

/** What the {@link LOAD} client saw; times are Unix ms. */
export interface LoadResult {
  total: number;
  failures: { start: number; end: number; task?: string; error: string }[];
  /** Per container that answered: when the last request it took began, and when it last finished one. */
  tasks: Record<string, { lastStart: number; lastEnd: number }>;
}

const LOAD = `import http from "node:http";
const { url, host, workers, seconds = 0, hold } = JSON.parse(process.argv[2]);
const until = Date.now() + seconds * 1000;
const result = { total: 0, failures: [], tasks: {} };
const ask = () => new Promise((resolve) => {
  const start = Date.now();
  let task;
  let over = false;
  const finish = (error) => {
    if (over) return;
    over = true;
    const end = Date.now();
    result.total += 1;
    if (task) {
      const seen = (result.tasks[task] ??= { lastStart: 0, lastEnd: 0 });
      seen.lastStart = Math.max(seen.lastStart, start);
      if (!error) seen.lastEnd = Math.max(seen.lastEnd, end);
    }
    if (error) result.failures.push({ start, end, task, error });
    resolve();
  };
  const req = http.get(url + "?hold=" + hold, { agent: false, headers: host ? { host } : {} }, (res) => {
    task = res.headers["x-task"];
    res.resume();
    res.on("end", () => finish(res.statusCode === 200 ? undefined : "HTTP " + res.statusCode));
    res.on("error", (error) => finish(error.code ?? error.message));
  });
  req.setTimeout(hold + 10000, () => req.destroy(new Error("timeout")));
  req.on("error", (error) => finish(error.code ?? error.message));
});
await Promise.all(Array.from({ length: workers }, async () => {
  do await ask(); while (Date.now() < until);
}));
console.log(JSON.stringify(result));
`;

const file = (name: string, content: string) =>
  `RUN echo ${Buffer.from(content).toString("base64")} | base64 -d > ${name}`;
const DOCKERFILE = [
  `FROM ${IMAGES.nodeAlpine.ref}`,
  file("/app.mjs", APP),
  file("/load.mjs", LOAD),
  "USER node",
  'CMD ["node", "/app.mjs"]',
  "",
].join("\n");

export interface DindNode {
  /** Its container on this computer, and its host name in the Swarm. */
  name: string;
  /** Its id in the Swarm. */
  id: string;
  /** Runs `command` in its shell and answers what it printed; a failure throws. */
  run(command: string, input?: string): string;
}

export interface DindSwarm {
  manager: DindNode;
  /** All of them, the manager first. */
  nodes: DindNode[];
  /** Builds {@link APP_IMAGE} on every node. */
  buildApp(): void;
  /**
   * Deploys `plan`'s stack as `opscrew-<app>`, as OpsCrew does on the user's own Swarm: its files
   * beside it, the values only in the command's environment. Answers the stack file.
   */
  deploy(plan: DeployPlan, values?: Record<string, string>): string;
  /**
   * Writes the version `stamp` writes once the app runs (for an image with a digest only, which
   * {@link APP_IMAGE} has not) into the volume of `stack`, which may not exist yet.
   */
  stamp(stack: string): void;
  /** Waits until all `copies` of `service` run (healthy, where it has a check). */
  up(service: string, copies?: number): Promise<void>;
  /** The running containers of `service`, each with its node. */
  containers(service: string): { node: DindNode; id: string }[];
  /** Removes the stack and waits until its containers and networks are gone. */
  removeStack(stack: string): Promise<void>;
  remove(): void;
}

/** Waits until `ready` answers something other than `false` or `undefined`; its failures count as no. */
export async function until<T>(
  what: string,
  ready: () => T | false | undefined,
  seconds = 180,
  state?: () => string,
): Promise<T> {
  const deadline = Date.now() + seconds * 1_000;
  let last: unknown;
  for (;;) {
    try {
      const value = ready();
      if (value !== false && value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) {
      throw new Error(`Not in time: ${what}\n${last ?? ""}\n${state?.() ?? ""}`);
    }
    await sleep(1_000);
  }
}

/** Starts `count` nodes and joins them; `remove` takes away all of it. */
export async function dindSwarm(count = 1): Promise<DindSwarm> {
  const run = `opscrew-113-${randomBytes(4).toString("hex")}`;
  const names = Array.from({ length: count }, (_, n) => `${run}-${n + 1}`);
  const remove = () => {
    for (const name of names) spawnSync("docker", ["rm", "--force", "--volumes", name]);
    spawnSync("docker", ["network", "rm", run]);
  };
  const shell = (name: string) => (command: string, input?: string) =>
    docker(["exec", "--interactive", name, "sh", "-c", command], { input: input ?? "" });
  try {
    docker(["network", "create", run]);
    for (const name of names) {
      docker([
        ...["run", "--detach", "--name", name, "--hostname", name, "--network", run],
        ...["--privileged", "--memory", "3g", "--env", "DOCKER_TLS_CERTDIR="],
        IMAGES.dockerDind.ref,
      ]);
    }
    const [first, ...others] = names.map(shell);
    if (first === undefined) throw new Error("A Swarm needs a node.");
    for (const node of [first, ...others]) {
      await until("Docker in the container", () => node("docker info --format '{{.ID}}'"), 90);
    }
    const address = first("hostname -i").split(/\s+/)[0];
    first(`docker swarm init --advertise-addr ${address}`);
    const token = first("docker swarm join-token --quiet worker");
    for (const node of others) node(`docker swarm join --token ${token} ${address}:2377`);
    const nodes = names.map((name) => ({
      name,
      id: shell(name)("docker info --format '{{.Swarm.NodeID}}'"),
      run: shell(name),
    }));
    const manager = nodes[0] as DindNode;

    const containers = (service: string) =>
      nodes.flatMap((node) =>
        node
          .run(`docker ps --quiet --filter label=com.docker.swarm.service.name=${service}`)
          .split("\n")
          .filter((id) => id !== "")
          .map((id) => ({ node, id })),
      );
    const looks = (service: string) =>
      manager.run(
        `docker service ps --no-trunc ${service} 2>&1; docker service logs --tail 30 ${service} 2>&1 || true`,
      );
    return {
      manager,
      nodes,
      buildApp() {
        for (const node of nodes) node.run(`docker build --quiet -t ${APP_IMAGE} -`, DOCKERFILE);
      },
      deploy(plan, values = {}) {
        const stack = `opscrew-${plan.app.name}`;
        const rendered = renderSwarmStack(plan, testContext(), {
          configs: "file",
          dataNodeId: manager.id,
          image: PUSHED_IMAGE,
        });
        const file = rendered.stack.content.replaceAll(PUSHED_IMAGE, APP_IMAGE);
        const dir = `/srv/${stack}`;
        manager.run(`mkdir -p ${dir}/configs`);
        manager.run(`cat > ${dir}/stack.yaml`, file);
        for (const { path, content } of rendered.configs) {
          manager.run(`cat > ${dir}/${path}`, content);
        }
        for (const key of swarmStackEnvKeys(file)) {
          if (values[key] === undefined) throw new Error(`The test gives no value for ${key}.`);
        }
        const exports = Object.entries(values).map(([key, value]) => `export ${key}='${value}'\n`);
        manager.run(
          `set -e; . /dev/stdin; cd ${dir}; docker stack deploy --detach=true --prune --resolve-image never -c stack.yaml ${stack}`,
          exports.join(""),
        );
        return file;
      },
      stamp(stack) {
        manager.run(
          `docker run --rm --user 0 --volume ${stack}_version:/version ${APP_IMAGE} sh -c 'echo 1 > /version/version'`,
        );
      },
      async up(service, copies = 1) {
        const list = `docker service ls --filter name=${service} --format '{{.Name}} {{.Replicas}}'`;
        await until(
          `${copies} of ${service}`,
          () => manager.run(list).split("\n").includes(`${service} ${copies}/${copies}`),
          300,
          () => looks(service),
        );
      },
      containers,
      async removeStack(stack) {
        manager.run(`docker stack rm ${stack}`);
        const label = `--filter label=com.docker.stack.namespace=${stack}`;
        await until(`${stack} is gone`, () =>
          nodes.every(
            (node) =>
              node.run(`docker ps --all --quiet ${label}; docker network ls --quiet ${label}`) === "",
          ),
        );
      },
      remove,
    };
  } catch (error) {
    remove();
    throw error;
  }
}
