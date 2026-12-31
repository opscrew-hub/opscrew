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
import type { RuntimeContext } from "../../runtime";
import { renderSwarmStack, swarmStackEnvKeys } from "../index";

export const MINUTES = 60_000;

/** The app's image on every node, which {@link DindSwarm.buildApp} makes. */
export const APP_IMAGE = "opscrew-test-app:1";
/** The registry on the manager that {@link DindSwarm.push} uses, and the app's name in it. */
const REGISTRY = "registry:3.0.0";
const LOCAL_NAME = "127.0.0.1:5000/shop";
/** What the stack is rendered with, as a deploy's; {@link APP_IMAGE} takes its place. */
const PUSHED_NAME = "ghcr.io/acme/shop";
const PUSHED_IMAGE = `${PUSHED_NAME}@sha256:${"ab".repeat(32)}`;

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

/** What a deploy of the test is given besides the plan and the values. */
export interface DindDeploy {
  /** What the stack is rendered with, over {@link testContext}'s. */
  context?: Partial<Pick<RuntimeContext, "acmeEmail" | "originTls">>;
  /** The digest of the app's image, from {@link DindSwarm.push}; {@link APP_IMAGE} without one. */
  digest?: string;
  /** Changes the stack file before it is deployed. */
  edit?(file: string): string;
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
  deploy(plan: DeployPlan, values?: Record<string, string>, options?: DindDeploy): string;
  /**
   * Pushes {@link APP_IMAGE} to a registry on the manager and answers its digest: only then does
   * the stack's `stamp` write the version, as after a real deploy.
   */
  push(): string;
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

/**
 * Where one of `secrets` shows although it must not: a config of the Swarm, the output or the files
 * of the containers of `service`, or its image. Each is one line.
 */
export function leaks(swarm: DindSwarm, service: string, ...secrets: string[]): string[] {
  const { run } = swarm.manager;
  const [{ id } = { id: "" }] = swarm.containers(service);
  const places = {
    "a config":
      "for c in $(docker config ls --quiet); do docker config inspect --format '{{json .Spec.Data}}' $c | tr -d '\"' | base64 -d; done",
    "the stack's files": "cat /srv/*/stack.yaml /srv/*/configs/* 2>/dev/null",
    "the log": `docker service logs --raw ${service} 2>&1`,
    "the container's files": `docker export ${id} | tar -xO 2>/dev/null`,
    "the image": `docker image history --no-trunc $(docker inspect --format '{{.Image}}' ${id})`,
  };
  return Object.entries(places)
    .filter(([, command]) => {
      const search = secrets.map((secret) => `-e '${secret}'`).join(" ");
      return run(`{ ${command}; } | grep -a -c -F ${search} || true`) !== "0";
    })
    .map(([place]) => place);
}

/** Starts `count` nodes of `memory` at most each and joins them; `remove` takes away all of it. */
export async function dindSwarm(count = 1, memory = "3g"): Promise<DindSwarm> {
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
        ...["--privileged", "--memory", memory, "--env", "DOCKER_TLS_CERTDIR="],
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
      deploy(plan, values = {}, { context, digest, edit = (text: string) => text } = {}) {
        const stack = `opscrew-${plan.app.name}`;
        const rendered = renderSwarmStack(plan, { ...testContext(), ...context }, {
          configs: "file",
          dataNodeId: manager.id,
          image: digest === undefined ? PUSHED_IMAGE : `${PUSHED_NAME}@${digest}`,
        });
        const file = edit(
          digest === undefined
            ? rendered.stack.content.replaceAll(PUSHED_IMAGE, APP_IMAGE)
            : rendered.stack.content.replaceAll(PUSHED_NAME, LOCAL_NAME),
        );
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
      push() {
        const tag = `${LOCAL_NAME}:1`;
        manager.run(
          `docker run --detach --name registry --publish 127.0.0.1:5000:5000 ${REGISTRY} && docker tag ${APP_IMAGE} ${tag} && for i in $(seq 1 30); do docker push --quiet ${tag} && exit 0; sleep 1; done; exit 1`,
        );
        const pushed = manager.run(
          `docker image inspect --format '{{index .RepoDigests 0}}' ${tag}`,
        );
        return pushed.slice(pushed.indexOf("@") + 1);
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
