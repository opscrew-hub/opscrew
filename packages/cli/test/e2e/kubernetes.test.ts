/**
 * An app in a real Kubernetes cluster (feature 111): k3s in a container, from a cluster with
 * nothing of OpsCrew's in it to an app that answers over HTTP, and back.
 *
 * 1. interview and design with the cluster's administrator login: refused, but the bootstrap file is
 *    written, and `kubectl apply` makes the restricted login from it;
 * 2. design with that login, adapt (OpsCrew's own Dockerfile), provision: the pods wait for an image
 *    and the pull request is open;
 * 3. the image, built from what the pull request holds and pushed to a private registry, and the
 *    generated workflow's own deploy step, whose `npx opscrew@…` runs this checkout's CLI;
 * 4. what each manifest promises: PORT, the numbered user, the app's Host in the probes and in a
 *    route's cron job with its token, the image's own entrypoint for a worker and a cron command;
 * 5. a release command that fails, or whose pod can't start, stops the rollout; then a rollback,
 *    status, drift, the scheduled check's own step, an app without a web process, and destroy, which
 *    leaves the namespace.
 *
 * Fakes: GitHub's API, and its answer on the registry token. k3s asks the test's registry for
 * `ghcr.io`, so the manifests keep the names a user's have, and the registry refuses a pull without
 * the login OpsCrew put into the namespace.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that may run a privileged container, git
 * and bash. On GitHub: `gh workflow run docker-tests.yml -f package=opscrew
 * -f files=test/e2e/kubernetes.test.ts`. Its containers, network, volume and images are removed.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FakeGitHub, rollbackGitHub, testKubernetesPlan } from "@opscrew/agents/testing";
import type { CommandRunner, FetchLike } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  GitOnlyRunner,
  git,
  projectContext,
  run,
  type TempProject,
  tempProject,
} from "../../src/ui/__fixtures__/harness";
import {
  docker,
  dockerSkipReason,
  imageIds,
  LABEL,
  removeNewImages,
  TEN_MINUTES,
  TWO_MINUTES,
  tail,
} from "./docker-support";
import { BASE_ANSWERS, initRepoWithBareOrigin, readPlan } from "./support";

const SKIP = dockerSkipReason();
if (SKIP !== undefined) console.warn(`Skipping the Kubernetes pass: ${SKIP}.`);

const K3S =
  "rancher/k3s:v1.37.4-k3s1@sha256:df13d70f3ae9f8b4fc60516ef6c78d6f7da7367e41016611ed9a7f2e9b804f9a";
const REGISTRY =
  "registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586";
/** Only for its `htpasswd`. */
const HTPASSWD =
  "httpd:2-alpine@sha256:5f1037c652aeef1cba075073b478cccb3427c3926acf939f838f3eba33425b34";

const RUN = `opscrew-k8s-${randomBytes(4).toString("hex")}`;
const CLUSTER = `${RUN}-k3s`;
const STORE = `${RUN}-registry`;
const NAMESPACE = "shop-prod";
const DOMAIN = "shop.example.com";
const IMAGE = "ghcr.io/acme/shop";
const OWNER = "acme";
/** The registry's password: what a GitHub token that may only read packages is. */
const PULL_TOKEN = randomBytes(16).toString("hex");
const API_KEY = randomBytes(16).toString("hex");

const runner = new NodeCommandRunner({ defaultTimeoutMs: TEN_MINUTES });
const TSX = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));

/** The app: as strict as real ones about its PORT, the host it is asked for and its cron token. */
const APP: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify({
    name: "shop",
    private: true,
    version: "0.1.0",
    type: "module",
    scripts: { start: "node server.js" },
    dependencies: { fastify: "5.12.7" },
  }),
  "version.txt": "v1\n",
  "server.js": `import { readFileSync } from "node:fs";
import Fastify from "fastify";

const { PORT, CRON_SECRET, API_KEY } = process.env;
if (!PORT) throw new Error("PORT is not set");
const version = readFileSync("version.txt", "utf8").trim();
let ticks = 0;
const fastify = Fastify({ logger: true });
fastify.addHook("onRequest", async (request, reply) => {
  if (request.hostname !== "${DOMAIN}") return reply.code(421).send("unknown host");
});
fastify.get("/", async () => ({
  version,
  ticks,
  uid: process.getuid(),
  key: Boolean(API_KEY),
}));
fastify.get("/health", async () => ({ status: "ok" }));
fastify.get("/api/tick", async (request, reply) => {
  if (request.headers.authorization !== "Bearer " + CRON_SECRET) return reply.code(401).send();
  ticks += 1;
  return { ticks };
});
await fastify.listen({ port: Number(PORT), host: "0.0.0.0" });
`,
  "say.js": `export const say = (what) =>
  console.log(what, JSON.stringify({ entry: Object.keys(process.env).includes("ENTRY"), uid: process.getuid(), key: Boolean(process.env.API_KEY) }));
`,
  "worker.js": `import { say } from "./say.js";
say("worker");
setInterval(() => {}, 1000);
process.on("SIGTERM", () => process.exit(0));
`,
  "report.js": `import { say } from "./say.js";
say("report");
`,
  "release.js": `import { readFileSync } from "node:fs";
const version = readFileSync("version.txt", "utf8").trim();
console.log("release of", version);
if (version === "broken") process.exit(3);
`,
};

async function dockerOk(args: string[], timeoutMs = TWO_MINUTES): Promise<string> {
  const result = await docker(args, timeoutMs);
  if (result.exitCode !== 0) {
    throw new Error(`docker ${args[0]} failed:\n${tail(`${result.stdout}\n${result.stderr}`)}`);
  }
  return result.stdout.trim();
}

const kubectl = (...args: string[]) => dockerOk(["exec", CLUSTER, "kubectl", ...args]);

async function until<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  ms = 4 * 60_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  let last = "";
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = String(error);
    }
    if (Date.now() > deadline) {
      const pods = await kubectl("get", "pods,jobs,ingress", "-A").catch(String);
      throw new Error(`Timed out waiting for ${what}. ${last}\n${pods}`);
    }
    await sleep(2_000);
  }
}

/** The host port Docker gave a container's port. */
async function hostPort(container: string, port: number): Promise<number> {
  return Number((await dockerOk(["port", container, `${port}/tcp`])).split(":").at(-1));
}

describe.skipIf(SKIP !== undefined)("an app in a real Kubernetes cluster", () => {
  const github = new FakeGitHub();
  let project: TempProject;
  let before: Set<string>;
  let env: Record<string, string | undefined>;
  let origin: string;
  let registryPort: number;
  let webPort: number;
  /** What the pull request holds: the checkout its workflow runs in. */
  let checkout: string;
  let name: string;
  const images: Record<string, string> = {};
  const recoveryKey = () => path.join(project.dir, "recovery-key.txt");
  let failed = false;

  // Each step goes on from the one before.
  beforeEach((ctx) => {
    if (failed) ctx.skip("an earlier step failed");
  });
  afterEach(({ task }) => {
    if (task.result?.state === "fail") failed = true;
  });

  /** GitHub's answer on the registry token, and the real sops; nothing else is reached. */
  const fetch: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://github.com/getsops/")) return globalThis.fetch(url, init);
    return url === "https://api.github.com/user"
      ? new Response(JSON.stringify({ login: OWNER }), {
          headers: { "x-oauth-scopes": "read:packages" },
        })
      : new Response("unavailable in tests", { status: 503 });
  };
  const onlyGit = new GitOnlyRunner();
  const withSops: CommandRunner = {
    run: (command, args, options) =>
      (path.basename(command).startsWith("sops") ? runner : onlyGit).run(command, args, options),
  };

  async function opscrew(
    args: string[],
    o: { code?: number; at?: TempProject } = {},
  ): Promise<string> {
    const at = o.at ?? project;
    const ctx = projectContext(
      { ...at, env: { ...at.env, ...env } },
      {
        services: {
          fetch,
          runner: withSops,
          clock: { now: () => new Date() },
          provision: { github },
          destroy: { github },
          rollback: { github: rollbackGitHub(github) },
        },
      },
    );
    const code = await run(ctx, ...args);
    const said = `${ctx.output}\n${ctx.errors}`;
    expect(code, `opscrew ${args.join(" ")}\n${tail(said)}`).toBe(o.code ?? 0);
    for (const secret of [PULL_TOKEN, API_KEY, env.OPSCREW_K8S_TOKEN]) {
      if (secret !== undefined) expect(said).not.toContain(secret);
    }
    return said;
  }

  /** Plans, reads the hash the plan asks to approve, and applies exactly that. */
  async function approved(args: string[], at?: TempProject): Promise<string> {
    const planned = await opscrew([...args, "--plan-only"], { at });
    const hash = /(?:--approve|Plan hash:) ([0-9a-f]{64})/.exec(planned)?.[1];
    if (hash === undefined) throw new Error(`No hash in:\n${tail(planned)}`);
    return opscrew([...args, "--approve", hash], { at });
  }

  /** Pushes `tag`'s image as the workflow would; its reference as the cluster knows it. */
  async function push(tag: string): Promise<string> {
    const local = `localhost:${registryPort}/acme/shop:${tag}`;
    await dockerOk(["tag", `${RUN}:${tag}`, local]);
    const config = path.join(project.dir, "docker-config");
    await mkdir(config, { recursive: true });
    const auth = Buffer.from(`${OWNER}:${PULL_TOKEN}`).toString("base64");
    await writeFile(
      path.join(config, "config.json"),
      JSON.stringify({ auths: { [`localhost:${registryPort}`]: { auth } } }),
    );
    const pushed = await dockerOk(["--config", config, "push", local], TEN_MINUTES);
    const digest = /digest: (sha256:[0-9a-f]{64})/.exec(pushed)?.[1];
    if (digest === undefined) throw new Error(`No digest in:\n${pushed}`);
    return `${IMAGE}@${digest}`;
  }

  /** An image on top of the first one, as another release of the app. */
  async function release(tag: string, lines: string[], files: Record<string, string>) {
    const dir = path.join(project.dir, `release-${tag}`);
    await mkdir(dir, { recursive: true });
    for (const [file, text] of Object.entries(files)) await writeFile(path.join(dir, file), text);
    const dockerfile = [`FROM ${RUN}:v1`, ...lines].join("\n");
    await writeFile(path.join(dir, "Dockerfile"), `${dockerfile}\n`);
    await dockerOk(["build", "-q", "-t", `${RUN}:${tag}`, dir], TEN_MINUTES);
    images[tag] = await push(tag);
  }

  /** One step of a workflow in the pull request, with its secrets as GitHub would fill them in. */
  async function step(
    file: string,
    find: (step: { id?: string; name?: string }) => boolean,
    values: Record<string, string>,
  ) {
    const workflow = parse(await readFile(path.join(checkout, file), "utf8")) as {
      jobs: Record<
        string,
        { steps: { id?: string; name?: string; run?: string; env?: Record<string, string> }[] }
      >;
    };
    const found = Object.values(workflow.jobs)
      .flatMap(({ steps }) => steps)
      .find(find);
    if (found?.run === undefined) throw new Error(`${file} has no such step.`);
    const secrets = new Map(
      [github.secrets, ...github.environments.values()].flatMap((stored) => [...stored]),
    );
    const filled = Object.entries(found.env ?? {}).map(([key, value]) => {
      const secret = /^\$\{\{ secrets\.(\w+) \}\}$/.exec(value)?.[1];
      const plain = value.includes("${{") ? undefined : value;
      const text = values[key] ?? (secret === undefined ? plain : secrets.get(secret));
      if (text === undefined) throw new Error(`The step reads ${key}, which nothing stored.`);
      return [key, text];
    });
    const shim = path.join(project.dir, "bin");
    await mkdir(shim, { recursive: true });
    // `npx --yes opscrew@<version> …` runs this checkout's CLI.
    await writeFile(
      path.join(shim, "npx"),
      `#!/bin/sh\nshift 2\nexec "${process.execPath}" "${TSX}" "${CLI}" "$@"\n`,
    );
    await chmod(path.join(shim, "npx"), 0o755);
    const output = path.join(project.dir, "github-output");
    await writeFile(output, "");
    const script = path.join(project.dir, "step.sh");
    await writeFile(script, found.run);
    const result = await runner.run("bash", ["-e", script], {
      cwd: checkout,
      env: {
        PATH: `${shim}${path.delimiter}${process.env.PATH ?? ""}`,
        HOME: project.dir,
        OPSCREW_HOME: path.join(project.dir, "runner-home"),
        RUNNER_TEMP: project.dir,
        GITHUB_OUTPUT: output,
        ...Object.fromEntries(filled),
      },
    });
    return {
      code: result.exitCode,
      said: `${result.stdout}\n${result.stderr}`,
      output: await readFile(output, "utf8"),
    };
  }

  const deploy = (image: string, mode = "deploy") =>
    step(".github/workflows/opscrew-deploy.yml", ({ id }) => id === "deploy", {
      IMAGE: image,
      MODE: mode,
    });

  /** What the app answers through the cluster's Ingress controller. */
  function ask(host = DOMAIN): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const request = http.get(
        { host: "127.0.0.1", port: webPort, path: "/", headers: { host }, timeout: 10_000 },
        (response) => {
          let body = "";
          response.on("data", (chunk) => {
            body += chunk;
          });
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.on("timeout", () => request.destroy(new Error("no answer")));
      request.on("error", reject);
    });
  }

  const answers = (what: string) =>
    until(what, async () => {
      const { status, body } = await ask();
      return status === 200 ? (JSON.parse(body) as Record<string, unknown>) : undefined;
    });

  /** Runs a cron job now; what it printed. */
  async function runCron(cron: string): Promise<string> {
    const job = `now-${cron}-${randomBytes(2).toString("hex")}`;
    await kubectl("-n", NAMESPACE, "create", "job", job, `--from=cronjob/${name}-cron-${cron}`);
    await kubectl(
      ...["-n", NAMESPACE, "wait", "--for=condition=complete", `job/${job}`, "--timeout=100s"],
    ).catch(async (error) => {
      const why = await kubectl("-n", NAMESPACE, "describe", "pods", "-l", `job-name=${job}`);
      throw new Error(`${error}\n${tail(why)}`);
    });
    const logs = await kubectl("-n", NAMESPACE, "logs", `job/${job}`);
    await kubectl("-n", NAMESPACE, "delete", "job", job);
    return logs;
  }

  beforeAll(async () => {
    before = await imageIds();
    project = await tempProject();
    for (const [file, text] of Object.entries(APP)) {
      await writeFile(path.join(project.root, file), text);
    }
    await writeFile(path.join(project.root, ".gitignore"), "node_modules/\n.opscrew/\n");
    origin = await initRepoWithBareOrigin(project, "https://github.com/acme/shop.git");
    env = {};

    await dockerOk(["network", "create", "--label", LABEL, RUN]);
    const htpasswd = await dockerOk(
      ["run", "--rm", "--entrypoint", "htpasswd", HTPASSWD, "-Bbn", OWNER, PULL_TOKEN],
      TEN_MINUTES,
    );
    const auth = path.join(project.dir, "htpasswd");
    await writeFile(auth, `${htpasswd}\n`);
    await dockerOk(
      [
        ...["run", "-d", "--name", STORE, "--label", LABEL, "--network", RUN],
        ...["-p", "127.0.0.1::5000", "-v", `${auth}:/auth/htpasswd:ro`],
        ...["-e", "REGISTRY_AUTH=htpasswd", "-e", "REGISTRY_AUTH_HTPASSWD_REALM=test"],
        ...["-e", "REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd", REGISTRY],
      ],
      TEN_MINUTES,
    );
    registryPort = await hostPort(STORE, 5000);
    const mirrors = path.join(project.dir, "registries.yaml");
    await writeFile(
      mirrors,
      `mirrors:\n  ghcr.io:\n    endpoint:\n      - "http://${STORE}:5000"\n`,
    );
    await dockerOk(
      [
        ...["run", "-d", "--name", CLUSTER, "--label", LABEL, "--network", RUN, "--privileged"],
        ...["--cgroupns=host", "--tmpfs", "/run", "--tmpfs", "/var/run"],
        ...["-v", "/var/lib/rancher/k3s", "-v", `${mirrors}:/etc/rancher/k3s/registries.yaml:ro`],
        ...["-p", "127.0.0.1::6443", "-p", "127.0.0.1::80", K3S],
        ...["server", "--disable=metrics-server"],
      ],
      TEN_MINUTES,
    );
    await until("the cluster and its Ingress controller", async () => {
      const ready = await kubectl("-n", "kube-system", "get", "deploy", "traefik", "-o", "json");
      const { status } = JSON.parse(ready) as { status?: { readyReplicas?: number } };
      return (status?.readyReplicas ?? 0) > 0 ? true : undefined;
    });
    webPort = await hostPort(CLUSTER, 80);
  }, TEN_MINUTES);

  afterAll(async () => {
    await docker(["rm", "-f", "-v", CLUSTER, STORE], TWO_MINUTES);
    await docker(["network", "rm", RUN]);
    if (before !== undefined) {
      const mine = [RUN, `localhost:${registryPort}/acme/shop`, K3S, REGISTRY, HTPASSWD];
      await removeNewImages(before, mine);
    }
    await project?.cleanup();
  }, TWO_MINUTES);

  it(
    "refuses the administrator's login, and plans with the one the bootstrap file makes",
    async () => {
      const port = await hostPort(CLUSTER, 6443);
      const admin = (await dockerOk(["exec", CLUSTER, "cat", "/etc/rancher/k3s/k3s.yaml"])).replace(
        "https://127.0.0.1:6443",
        `https://127.0.0.1:${port}`,
      );
      const kubeconfig = path.join(project.dir, "kubeconfig");
      await writeFile(kubeconfig, admin, { mode: 0o600 });
      const values = path.join(project.dir, "production.env");
      await writeFile(values, `API_KEY=${API_KEY}\n`);
      env = { KUBECONFIG: kubeconfig, OPSCREW_APP_ENV_FILE: values };
      const file = path.join(project.dir, "answers.yaml");
      await writeFile(
        file,
        JSON.stringify({
          ...BASE_ANSWERS,
          provider: "kubernetes",
          domain: DOMAIN,
          dnsProvider: "other",
          "kubernetes.context": "default",
          "kubernetes.namespace": NAMESPACE,
          "kubernetes.clusterKind": "k3s",
          "kubernetes.ingressClassName": "traefik",
        }),
      );
      await opscrew(["analyze", "--no-ai"]);
      await opscrew(["interview", "--answers", file]);
      const refused = await opscrew(["design"], { code: 1 });
      expect(refused).toContain("bootstrap-rbac.yaml");

      const bootstrap = await readFile(
        path.join(project.root, "opscrew", "k8s", "bootstrap-rbac.yaml"),
        "utf8",
      );
      await dockerOk(["exec", CLUSTER, "sh", "-c", `echo '${bootstrap}' | kubectl apply -f -`]);
      const cluster = (
        parse(admin) as {
          clusters: { cluster: { server: string; "certificate-authority-data": string } }[];
        }
      ).clusters[0]?.cluster;
      env = {
        OPSCREW_APP_ENV_FILE: values,
        OPSCREW_GHCR_READ_TOKEN: PULL_TOKEN,
        OPSCREW_K8S_SERVER: cluster?.server,
        OPSCREW_K8S_CA_DATA: cluster?.["certificate-authority-data"],
        OPSCREW_K8S_TOKEN: await kubectl(
          ...["create", "token", "opscrew-deployer", "-n", NAMESPACE, "--duration=2160h"],
        ),
      };
      await opscrew(["design"]);
    },
    TWO_MINUTES * 2,
  );

  it(
    "provisions the namespace and opens the pull request, with no image yet",
    async () => {
      const file = path.join(project.root, "opscrew", "plan.yaml");
      const plan = await readPlan(project.root);
      name = plan.app.name;
      const own = plan.app.env.filter((variable) => variable.name !== "CRON_SECRET");
      await writeArtifact(
        "plan",
        file,
        DeployPlanSchema.parse({
          ...plan,
          app: {
            ...plan.app,
            healthPath: "/health",
            releaseCommand: "node release.js",
            env: [...own, { name: "CRON_SECRET", secret: true, source: "generated" }],
          },
          processes: {
            workers: [{ name: "mail", command: "node worker.js", source: "user" }],
            cron: [
              { name: "report", schedule: "* * * * *", command: "node report.js" },
              { name: "tick", schedule: "0 0 1 1 *", route: "/api/tick" },
            ],
          },
        }),
      );
      await opscrew(["adapt", "--no-ai", "--no-push", "--yes"]);
      const { env: gitEnv, root } = project;
      await git(gitEnv, root, "checkout", "-q", "main");
      await git(gitEnv, root, "merge", "-q", "opscrew/prepare-deploy");
      await git(gitEnv, root, "push", "-q", "origin", "main");

      const said = await approved(["provision", "--yes", "--key-out", recoveryKey()]);
      expect(said).toContain("/pull/");
      const waiting = await kubectl("-n", NAMESPACE, "get", "cronjobs,jobs", "-o", "json");
      const made = JSON.parse(waiting) as {
        items: { kind: string; spec: { suspend?: boolean } }[];
      };
      expect(made.items.map(({ kind, spec }) => [kind, spec.suspend])).toEqual([
        ["CronJob", true],
        ["CronJob", true],
      ]);
      expect(await opscrew(["status"])).toContain("first deploy");

      checkout = path.join(project.dir, "checkout");
      const head = github.pulls.at(-1)?.head ?? "";
      await git(gitEnv, project.dir, "clone", "-q", "-b", head, origin, checkout);
      // The user merges it and pulls.
      await git(gitEnv, root, "fetch", "-q", origin, head);
      await git(gitEnv, root, "reset", "-q", "--hard", "FETCH_HEAD");
    },
    TEN_MINUTES,
  );

  it(
    "deploys OpsCrew's own Dockerfile with the generated step, and the app answers",
    async () => {
      expect(await readFile(path.join(checkout, "Dockerfile"), "utf8")).toMatch(/^USER [a-z]+$/m);
      await dockerOk(["build", "-q", "-t", `${RUN}:v1`, checkout], TEN_MINUTES);
      images.v1 = await push("v1");
      const { code, said, output } = await deploy(images.v1);
      expect(code, tail(said)).toBe(0);
      expect(output).toBe("previous=\n");
      expect(said).toContain("Release Job");

      const app = await answers("the app through the Ingress controller");
      expect(app).toMatchObject({ version: "v1", key: true, ticks: 0 });
      expect(app.uid).not.toBe(0);
      const worker = await kubectl("-n", NAMESPACE, "logs", `deploy/${name}-worker-mail`);
      expect(worker).toMatch(/worker .*"key":true/);
    },
    TEN_MINUTES * 2,
  );

  it(
    "goes on from another computer, with the recovery copy of the pull request",
    async () => {
      await rm(path.join(project.root, ".opscrew"), { recursive: true });
      await rm(path.join(project.env.OPSCREW_HOME ?? "", "projects"), { recursive: true });
      // Without OpsCrew's records, a deploy of the workflow is still no drift.
      await opscrew(["drift"]);
      await opscrew(["secrets", "restore", "--key-file", recoveryKey()]);
      expect(await readdir(path.join(project.root, ".opscrew"))).toContain("kubernetes.prod.json");
      const home = await readdir(path.join(project.env.OPSCREW_HOME ?? "", "projects"), {
        recursive: true,
      });
      expect(home.map((file) => path.basename(file))).toEqual(
        expect.arrayContaining(["kubernetes-env.key", "generated_values.json"]),
      );
      // The same values, so nothing restarts.
      const planned = await opscrew(["provision", "--yes", "--plan-only"]);
      expect(planned).not.toContain("secret-hash");
    },
    TEN_MINUTES,
  );

  it(
    "runs the cron jobs: a command in the app's image, and a route with its token",
    async () => {
      expect(await runCron("report")).toMatch(/report .*"key":true/);
      await runCron("tick");
      expect((await answers("the app")).ticks).toBe(1);
      // The schedule the first deploy started.
      await until("a scheduled run", async () => {
        const cron = ["get", "cronjob", `${name}-cron-report`];
        const at = await kubectl(
          ...["-n", NAMESPACE, ...cron, "-o", "jsonpath={.status.lastSuccessfulTime}"],
        );
        return at === "" ? undefined : at;
      });
    },
    TEN_MINUTES,
  );

  it(
    "keeps the image's own entrypoint for every process",
    async () => {
      const cmd = await dockerOk([
        ...["image", "inspect", "--format", "{{json .Config.Cmd}}", `${RUN}:v1`],
      ]);
      await release(
        "v2",
        [
          "COPY --chmod=755 entry.sh /entry.sh",
          "COPY version.txt ./",
          'ENTRYPOINT ["/entry.sh"]',
          `CMD ${cmd}`,
        ],
        { "entry.sh": '#!/bin/sh\nexport ENTRY=yes\nexec "$@"\n', "version.txt": "v2\n" },
      );
      const { code, said, output } = await deploy(images.v2 ?? "");
      expect(code, tail(said)).toBe(0);
      expect(output).toBe(`previous=${images.v1}\n`);
      expect((await answers("the new release")).version).toBe("v2");
      const worker = await kubectl("-n", NAMESPACE, "logs", `deploy/${name}-worker-mail`);
      expect(worker).toContain('"entry":true');
      expect(await runCron("report")).toContain('"entry":true');
    },
    TEN_MINUTES * 2,
  );

  it(
    "stops at a release command that fails, with the running release untouched",
    async () => {
      await release("broken", ["COPY version.txt ./"], { "version.txt": "broken\n" });
      const { code, said } = await deploy(images.broken ?? "");
      expect(code).not.toBe(0);
      expect(said).toContain("release of broken");
      const image = await kubectl(
        ...["-n", NAMESPACE, "get", "deploy", `${name}-web`, "-o"],
        "jsonpath={.spec.template.spec.containers[0].image}",
      );
      expect(image).toBe(images.v2);
      expect((await answers("the running release")).version).toBe("v2");
    },
    TEN_MINUTES,
  );

  it(
    "gives up on a release command whose image can't be pulled, and leaves no Job behind",
    async () => {
      const missing = `${IMAGE}@sha256:${"0".repeat(63)}1`;
      const { code, said } = await deploy(missing);
      expect(code).not.toBe(0);
      expect(said).toMatch(/its command never started: (ErrImagePull|ImagePullBackOff)/);
      const jobs = await kubectl("-n", NAMESPACE, "get", "jobs", "-o", "name");
      expect(jobs).not.toContain("0".repeat(12));
      expect((await answers("the running release")).version).toBe("v2");
    },
    TEN_MINUTES,
  );

  it(
    "rolls back, and finds the cluster as the manifests say",
    async () => {
      await approved(["rollback", "--to", images.v1 ?? ""]);
      expect((await answers("the release before")).version).toBe("v1");
      // The next push must not undo it.
      expect(await opscrew(["rollback", "--list"])).toContain("are paused since");
      expect(await opscrew(["status"])).toContain(`${name}-web: 1/1 ready`);
      expect(await opscrew(["logs", "--service", "mail"])).toContain("worker {");
      // Exits 0 only when nothing differs.
      await opscrew(["drift"]);
    },
    TEN_MINUTES,
  );

  it(
    "reads the pods in the scheduled check's own step",
    async () => {
      const { code, said } = await step(
        ".github/workflows/opscrew-check.yml",
        (found) => found.name === "Read the app's pods and scheduled jobs",
        {},
      );
      expect(code, tail(said)).toBe(0);
      const read = await readFile(path.join(project.dir, "opscrew-pods.json"), "utf8");
      expect(JSON.parse(read)).toEqual({ version: 1, problems: [] });
    },
    TEN_MINUTES,
  );

  it(
    "runs an app without a web process in the same namespace, with nothing that lets traffic in",
    async () => {
      await release("bot", ['CMD ["node", "worker.js"]'], {});
      const bot = await tempProject();
      try {
        await writeFile(path.join(bot.root, "Dockerfile"), "FROM node:24-alpine\nUSER node\n");
        await writeFile(path.join(bot.root, ".gitignore"), ".opscrew/\n");
        await initRepoWithBareOrigin(bot, "https://github.com/acme/bot.git");
        const base = testKubernetesPlan({ appName: "bot", namespace: NAMESPACE });
        const { port: _port, healthPath: _path, ...app } = base.app;
        const plan = DeployPlanSchema.parse({
          ...base,
          app: { ...app, healthCheck: { kind: "process" } },
          deploy: { ...base.deploy, strategy: "recreate" },
        });
        await mkdir(path.join(bot.root, "opscrew"), { recursive: true });
        await writeArtifact("plan", path.join(bot.root, "opscrew", "plan.yaml"), plan);
        await approved(["provision", "--yes", "--image", images.bot ?? ""], bot);
        expect(await opscrew(["status"], { at: bot })).toContain("bot-web: 1 of 1 pod ready");
        const open = await kubectl(
          ...["-n", NAMESPACE, "get", "service,ingress", "-l", "opscrew.dev/app=bot", "-o", "name"],
        );
        expect(open).toBe("");
        // The first app still uses the namespace's login, so its removal isn't offered.
        expect(await opscrew(["destroy", "--confirm", "bot"], { at: bot })).not.toContain(
          "delete rolebinding",
        );
      } finally {
        await bot.cleanup();
      }
    },
    TEN_MINUTES,
  );

  it(
    "destroys what it made, and leaves the namespace and its login",
    async () => {
      const said = await opscrew(["destroy", "--confirm", name]);
      expect(said).toContain("delete rolebinding,role,serviceaccount opscrew-deployer");
      const kinds = "deploy,svc,ingress,cronjob,secret,networkpolicy";
      const left = ["get", kinds, "-l", "opscrew.dev/app", "-o", "name"];
      expect(await kubectl("-n", NAMESPACE, ...left)).toBe("");
      expect(await kubectl("get", "namespace", NAMESPACE, "-o", "name")).toBe(
        `namespace/${NAMESPACE}`,
      );
      expect(await kubectl("-n", NAMESPACE, "get", "sa", "opscrew-deployer", "-o", "name")).toBe(
        "serviceaccount/opscrew-deployer",
      );
      const stored = [github.secrets, ...github.environments.values()].flatMap((all) => [
        ...all.keys(),
      ]);
      expect(stored.filter((secret) => secret.includes("K8S"))).toEqual([]);
    },
    TEN_MINUTES,
  );
});
