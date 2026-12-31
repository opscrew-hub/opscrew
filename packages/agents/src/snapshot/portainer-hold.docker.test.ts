/**
 * Data that a restore left partly changed (#571), on a real, throwaway Portainer CE with this
 * computer's Docker: the app's stack exactly as OpsCrew renders it, with a real PostgreSQL and
 * containers that only sleep in place of the app, its worker, its cron and the tunnel.
 *
 * A restore whose load fails twice leaves the mark. While it is there, no deploy, and no
 * `opscrew start` after a stop (which removes the containers), starts the app, its worker or its
 * cron, while PostgreSQL runs; the restore the texts name then brings the data back and starts them.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon. Passwords and tokens are made at
 * runtime and never printed. It removes its containers, volumes, network and the images it pulled.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  inspectCertificate,
  type PortainerClient,
  pinnedRequest,
  portainerClient,
} from "@opscrew/connector-portainer";
import type { DockerTransport } from "@opscrew/contracts";
import {
  fillPortainerStack,
  IMAGES,
  NO_VERSION_MARK,
  portainerSnapshotsVolume,
  portainerStackName,
  renderPortainerStack,
} from "@opscrew/iac-templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { controlApp } from "../app-control/run";
import { recordPortainerConnection } from "../shared";
import { portainerPlan } from "../testing";
import { DB_SECRET, type PortainerWorld, portainerWorld } from "./__fixtures__/portainer";
import { stagingPlan } from "./__fixtures__/world";
import { restoreSnapshot } from "./restore";
import { takeSnapshot } from "./take";
import type { SnapshotServices } from "./types";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping partly changed data in Portainer: ${SKIP}.`);

type PortainerClientFactory = NonNullable<NonNullable<SnapshotServices["portainer"]>["client"]>;

const MINUTES = 60_000;
const RUN = `opscrew-t571-${randomBytes(4).toString("hex")}`;
/** What runs in place of the app: a real image pinned by digest, as the app's is. */
const APP_IMAGE = `busybox@${IMAGES.busybox.ref.split("@")[1]}`;
const APP = ["app", "cron", "jobs"];

/** Runs `docker`; a failure names only the command (its output can hold the setup token). */
function docker(...args: string[]): string {
  const run = spawnSync("docker", args, { encoding: "utf8", timeout: 10 * MINUTES });
  if (run.status !== 0) throw new Error(`docker ${args[0]} failed (exit ${run.status}).`);
  return `${run.stdout}${run.stderr}`.trim();
}

async function until<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 3 * MINUTES;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(1_000);
  }
}

/** A fresh Portainer's administrator token and its local environment. */
async function setUp(url: string, certFingerprint: string) {
  const request = pinnedRequest({ url, certFingerprint });
  const api = async (path: string, body?: object, headers: Record<string, string> = {}) => {
    const form = path === "/api/endpoints";
    const boundary = `opscrew-${randomBytes(12).toString("hex")}`;
    const text = form
      ? `${Object.entries(body ?? {})
          .map(
            ([name, value]) =>
              `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          )
          .join("")}--${boundary}--\r\n`
      : JSON.stringify(body);
    const answer = await request({
      method: body === undefined ? "GET" : "POST",
      path,
      headers: {
        Accept: "application/json",
        ...(body === undefined
          ? {}
          : {
              "Content-Type": form
                ? `multipart/form-data; boundary=${boundary}`
                : "application/json",
            }),
        ...headers,
      },
      timeoutMs: MINUTES,
      ...(body === undefined ? {} : { body: text }),
    });
    if (answer.status < 200 || answer.status >= 300) {
      throw new Error(`Portainer refused ${path} (HTTP ${answer.status}).`);
    }
    return (answer.body === "" ? {} : JSON.parse(answer.body)) as Record<string, unknown>;
  };
  await until("Portainer's API", () => api("/api/system/status"));
  const setup = /^\s*setup_token=([0-9a-f]{16,})\b/m.exec(docker("logs", RUN))?.[1];
  const password = randomBytes(24).toString("base64url");
  await api(
    "/api/users/admin/init",
    { Username: "admin", Password: password },
    setup === undefined ? {} : { "X-Setup-Token": setup },
  );
  const { jwt } = await api("/api/auth", { Username: "admin", Password: password });
  const session = { Authorization: `Bearer ${String(jwt)}` };
  const environment = await api(
    "/api/endpoints",
    { Name: "local", EndpointCreationType: "1" },
    session,
  );
  const token = await api("/api/users/1/tokens", { description: RUN, password }, session);
  return { environmentId: Number(environment.Id), token: String(token.rawAPIKey) };
}

describe.skipIf(SKIP !== undefined)("partly changed data in a real Portainer", () => {
  let world: PortainerWorld;
  let services: SnapshotServices;
  let client: PortainerClient;
  let environmentId = 0;
  let stackId = 0;
  let compose = "";
  let stack = "";
  let volume = "";
  /** While true, every load of the database fails, as a disk that is full makes it. */
  let broken = false;
  const pulled: string[] = [];
  const env = [
    { name: "OPSCREW_DB_USER", value: "app" },
    { name: "OPSCREW_DB_NAME", value: "app" },
    { name: "OPSCREW_DB_PASSWORD", value: DB_SECRET },
  ];

  /** The stack's containers by service, with their states. */
  const states = (): Record<string, string> =>
    Object.fromEntries(
      docker(
        "ps",
        "-a",
        "--filter",
        `label=com.docker.compose.project=${stack}`,
        "--format",
        '{{.Label "com.docker.compose.service"}} {{.State}}',
      )
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ") as [string, string]),
    );
  const appStates = () => APP.map((name) => states()[name]);
  const status = async () => (await client.getStack(stackId))?.status;
  const sql = (query: string) =>
    docker(
      "exec",
      `${stack}-db-1`,
      "psql",
      "-X",
      "-A",
      "-t",
      "-U",
      "app",
      "-d",
      "app",
      "-c",
      query,
    );
  const file = (name: string) =>
    docker(
      "run",
      "--rm",
      "-v",
      `${volume}:/snapshots:ro`,
      IMAGES.busybox.ref,
      "sh",
      "-c",
      `cat /snapshots/${name} 2> /dev/null || true`,
    );
  const control = (verb: "start" | "stop" | "restart") =>
    controlApp(world.deps, {
      verb,
      services: {
        portainer: services.portainer as { client: PortainerClientFactory },
        ...(services.github === undefined ? {} : { github: services.github }),
      },
    });
  const failure = async (promise: Promise<unknown>) =>
    promise.then(
      () => "",
      (error: { message: string; hint?: string }) => `${error.message} ${error.hint ?? ""}`,
    );

  beforeAll(async () => {
    for (const ref of [
      IMAGES.portainer.ref,
      IMAGES.postgres.ref,
      IMAGES.busybox.ref,
      IMAGES.caddy.ref,
      IMAGES.curl.ref,
    ]) {
      if (spawnSync("docker", ["image", "inspect", ref]).status !== 0) pulled.push(ref);
      docker("pull", "-q", ref);
    }
    docker("pull", "-q", APP_IMAGE);
    docker(
      "run",
      "-d",
      "--name",
      RUN,
      "-p",
      "127.0.0.1::9443",
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-v",
      `${RUN}-data:/data`,
      IMAGES.portainer.ref,
    );
    const url = `https://127.0.0.1:${docker("port", RUN, "9443/tcp").split(":").pop()}`;
    const { fingerprint } = await until("Portainer's certificate", () => inspectCertificate(url));
    const portainer = await setUp(url, fingerprint);
    environmentId = portainer.environmentId;

    const plan = stagingPlan([{ kind: "postgres", name: "db" }], {
      base: portainerPlan({ deployed: true, environmentId }),
      fields: {
        processes: {
          workers: [{ name: "jobs", command: "node jobs.js", source: "user" }],
          cron: [{ name: "tick", schedule: "* * * * *", command: "true" }],
        },
      },
    });
    stack = portainerStackName(plan);
    volume = portainerSnapshotsVolume(plan);
    world = await portainerWorld(plan);
    world.deps.env = { ...world.deps.env, PORTAINER_API_KEY: portainer.token };
    await recordPortainerConnection(world.deps.paths, {
      url,
      certFingerprint: fingerprint,
      environmentId,
      environmentName: "local",
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "tunnel" },
      created: { stacks: [], volumes: [volume] },
    });
    const factory: PortainerClientFactory = (endpoint, token, deps) => {
      const real = portainerClient(endpoint, token, deps);
      const transport = (id: number, node: string | undefined): DockerTransport => {
        const inner = real.dockerProxyTransport(id, node);
        return {
          ...inner,
          request: (init) =>
            inner.request(
              broken && typeof init.body === "string"
                ? { ...init, body: init.body.replaceAll("pg_restore", "false") }
                : init,
            ),
        };
      };
      return { ...real, dockerProxyTransport: transport };
    };
    client = portainerClient({ url, certFingerprint: fingerprint }, portainer.token);
    services = {
      ...(world.services.github === undefined ? {} : { github: world.services.github }),
      portainer: { client: factory },
    };

    const image = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
    const context = {
      opscrewVersion: "0.1.0",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "",
    };
    const rendered = parse(
      fillPortainerStack(renderPortainerStack(plan, context).content, image).replaceAll(
        image,
        APP_IMAGE,
      ),
    ) as { services: Record<string, Record<string, unknown>> };
    for (const name of [...APP, "cloudflared"]) {
      const service = rendered.services[name];
      if (service === undefined) throw new Error(`The stack has no service ${name}.`);
      Object.assign(service, { image: APP_IMAGE, entrypoint: ["sleep"], command: ["36000"] });
    }
    compose = stringify(rendered);
  }, 15 * MINUTES);

  afterAll(() => {
    const quiet = (...args: string[]) => void spawnSync("docker", args, { timeout: 2 * MINUTES });
    const ids = spawnSync(
      "docker",
      ["ps", "-aq", "--filter", `label=com.docker.compose.project=${stack}`],
      { encoding: "utf8" },
    )
      .stdout.split(/\s+/)
      .filter((id) => id !== "");
    if (stack !== "" && ids.length > 0) quiet("rm", "-f", ...ids);
    quiet("rm", "-f", RUN);
    quiet("volume", "rm", `${RUN}-data`, volume, `${stack}_db_data`, `${stack}_version`);
    quiet("network", "rm", `${stack}_internal`);
    if (pulled.length > 0) quiet("image", "rm", ...pulled);
  }, 5 * MINUTES);

  it(
    "starts the database and never the app, its worker or its cron, until the restore",
    async () => {
      stackId = (await client.createStringStack(environmentId, { name: stack, compose, env })).id;
      await until("the stack", async () => ((await status()) === 1 ? true : undefined));
      await until("the stamp", async () => (file(".running") === APP_IMAGE ? true : undefined));
      expect(appStates()).toEqual(["running", "running", "running"]);

      sql("CREATE TABLE t (v text); INSERT INTO t VALUES ('before')");
      const { id } = await takeSnapshot(world.deps, { services });
      sql("INSERT INTO t VALUES ('after')");

      // A restore that fails twice.
      broken = true;
      const stuck = await failure(restoreSnapshot(world.deps, id, { services }));
      broken = false;
      expect(stuck).toContain("putting the data back as it was before the restore failed too");
      expect(stuck).toContain("the stack's own check keeps every deploy from starting the app");
      expect(file(".restored")).toContain(NO_VERSION_MARK);
      expect(appStates()).toEqual(["exited", "exited", "exited"]);

      // A deploy: Compose stops at the snapshot step, whose log names the command that says what to do.
      await client.updateStringStack(stackId, environmentId, { compose: `${compose}# 2\n`, env });
      await until("the deploy's end", async () => ((await status()) === 4 ? true : undefined));
      const message = (await client.getStack(stackId))?.deploymentStatus.at(-1)?.message;
      expect(message).toContain(`service "snapshot" didn't complete successfully`);
      expect(docker("logs", `${stack}-snapshot-1`)).toMatch(
        /a restore failed halfway .* Run opscrew status/,
      );
      expect(appStates()).not.toContain("running");
      expect(states().db).toBe("running");

      // Stopped, which removes every container, and started: twice, as each start must hold.
      for (let time = 0; time < 2; time++) {
        await control("stop");
        expect(await status()).toBe(2);
        expect(states()).toEqual({});
        expect(await failure(control("restart"))).toContain("Run `opscrew start`");
        const { summary } = await control("start");
        expect(summary).toContain("db runs, and the app, its workers and cron stay down");
        expect(states()).toMatchObject({ db: "running", snapshot: "exited" });
        expect(appStates()).toEqual(["created", "created", "created"]);
      }

      // The restore, from the snapshot of before the failed one: the data, then the app.
      await restoreSnapshot(world.deps, id, { services });
      expect(sql("SELECT v FROM t")).toBe("before");
      expect(file(".restored")).toBe("");
      expect(states()).toMatchObject({ caddy: "running", cloudflared: "running" });
      expect(appStates()).toEqual(["running", "running", "running"]);

      // And the stack starts whole again through Portainer, which then no longer shows an error.
      await control("restart");
      expect(await status()).toBe(1);
      expect(appStates()).toEqual(["running", "running", "running"]);
      expect(sql("SELECT v FROM t")).toBe("before");
    },
    20 * MINUTES,
  );
});
