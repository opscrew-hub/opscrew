/**
 * A real, throwaway Kubernetes cluster of one node for the container tests: k3s in a container of
 * this computer's Docker, with its own network policy controller on. Its namespaces can enforce the
 * restricted Pod Security profile. Tests only.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const MINUTES = 60_000;
const IMAGE =
  "rancher/k3s:v1.35.12-k3s1@sha256:e3b28e9af06f7e25ca4a056d340ef52ca43d47f85b68455b723d72ef4e96a49a";

/** Waits until `done` is true; its errors count as not yet. */
export async function until(
  what: string,
  done: () => boolean | Promise<boolean>,
  timeoutMs = 3 * MINUTES,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      if (await done()) return;
      last = undefined;
    } catch (error) {
      last = error;
    }
    if (Date.now() > end) throw new Error(`Waited too long for ${what}. ${last ?? ""}`);
    await sleep(1_000);
  }
}

function docker(args: readonly string[], input?: string) {
  const ran = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 10 * MINUTES,
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return { code: ran.status ?? -1, out: ran.stdout ?? "", err: ran.stderr ?? String(ran.error) };
}

export class K3s {
  constructor(private readonly name: string) {}

  /** `kubectl` as the cluster's admin; `input` is its standard input. */
  try(args: readonly string[], input?: string) {
    return docker(
      ["exec", ...(input === undefined ? [] : ["-i"]), this.name, "kubectl", ...args],
      input,
    );
  }

  kubectl(args: readonly string[], input?: string): string {
    const { code, out, err } = this.try(args, input);
    if (code !== 0) throw new Error(`kubectl ${args.join(" ")} ended with ${code}: ${err}`);
    return out.trim();
  }

  /** Starts a `kubectl` command that goes on by itself. */
  detached(args: readonly string[]): void {
    docker(["exec", "--detach", this.name, "kubectl", ...args]);
  }

  /** Keeps what a container says from now on, also once its pod is gone, and returns a read of it. */
  keepLog(namespace: string, pod: string, container: string): () => string {
    const file = `/tmp/${pod}.log`;
    const logs = `kubectl logs --follow -n ${namespace} ${pod} -c ${container} > ${file} 2>&1`;
    docker(["exec", "--detach", this.name, "sh", "-c", logs]);
    return () => docker(["exec", this.name, "cat", file]).out;
  }

  json<T>(args: readonly string[]): T {
    return JSON.parse(this.kubectl([...args, "-o", "json"])) as T;
  }

  /** What OpsCrew logs in with: the token of `account`, which its own file created. */
  environment(namespace: string, account: string): Record<string, string> {
    const port = docker(["port", this.name, "6443/tcp"]).out.trim().split("\n")[0]?.split(":").at(-1);
    return {
      OPSCREW_K8S_SERVER: `https://127.0.0.1:${port}`,
      OPSCREW_K8S_CA_DATA: this.kubectl([
        "config",
        "view",
        "--raw",
        "-o",
        "jsonpath={.clusters[0].cluster.certificate-authority-data}",
      ]),
      OPSCREW_K8S_TOKEN: this.kubectl([
        "create",
        "token",
        account,
        "-n",
        namespace,
        "--duration=24h",
      ]),
    };
  }

  remove(): void {
    docker(["rm", "--force", "--volumes", this.name]);
  }
}

/**
 * Starts a cluster and waits until its node and its default storage class are there. Without
 * `enforcesPolicies` it takes network policies and does nothing with them, as many clusters do.
 */
export async function startK3s({ enforcesPolicies = true } = {}): Promise<K3s> {
  const name = `opscrew-k3s-${randomBytes(4).toString("hex")}`;
  const cluster = new K3s(name);
  const started = docker([
    "run",
    "--detach",
    "--privileged",
    "--name",
    name,
    "--tmpfs",
    "/run",
    "--publish",
    "127.0.0.1:0:6443",
    IMAGE,
    "server",
    "--disable=traefik",
    "--disable=servicelb",
    "--disable=metrics-server",
    ...(enforcesPolicies ? [] : ["--disable-network-policy"]),
  ]);
  if (started.code !== 0) throw new Error(`k3s didn't start: ${started.err}`);
  try {
    await until("the cluster's node", () =>
      cluster.kubectl(["get", "nodes"]).includes(" Ready"),
    );
    await until("its storage class", () =>
      cluster.kubectl(["get", "storageclass"]).includes("local-path"),
    );
  } catch (error) {
    const { out, err } = docker(["logs", "--tail", "40", name]);
    cluster.remove();
    throw new Error(`${error}\n${out}${err}`);
  }
  return cluster;
}
