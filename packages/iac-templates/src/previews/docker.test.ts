import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  formatHtpasswdLine,
  generateP256,
  hashBasicAuthPassword,
  selfSignedClientCertificate,
} from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { gitlabPlan, JOB_TOKEN, type Project, runJob, serverOf } from "./__fixtures__/gitlab";
import { BASE, previewPlan } from "./__fixtures__/plans";
import { commit, PreviewServer, shWorks } from "./__fixtures__/server";

/*
 * opscrew-preview on a real Docker: up, an update, list and down of a preview whose app is the
 * pinned unprivileged nginx image (it answers on port 8080), with the real shared edge (Caddy, with
 * a self-signed certificate in place of the Origin CA one, and kamal-proxy, published on loopback
 * ports here), and nothing of the preview left afterwards. A second app has a PostgreSQL of the
 * preview's own, which its release command, its seed and the app itself use. Only
 * the registry login is faked (the image is public) and flock is a shim (Git for Windows has none).
 * A merge request's preview on GitLab (#800) runs the jobs of the pipeline OpsCrew renders with a
 * registry here that takes only the job's token, as GitLab's does.
 * Runs only with OPSCREW_DOCKER_TESTS=1, and never beside an OpsCrew edge this Docker already runs.
 */

function docker(...args: string[]) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 300_000 });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  if (!shWorks()) return "sh is not available";
  if (docker("version", "--format", "{{.Server.Version}}").status !== 0) {
    return "Docker is not available";
  }
  if (docker("network", "inspect", "opscrew-edge").status === 0) {
    return "this Docker already runs an OpsCrew edge (network opscrew-edge)";
  }
  return undefined;
}

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping opscrew-preview on Docker: ${reason}`);

/** A pinned image by digest alone, as a preview's image (`<IMAGE_NAME>@sha256:<digest>`). */
const byDigest = (ref: string) => ref.replace(/:[^:@]+@/, "@").split("@") as [string, string];

const [APP_IMAGE, DIGEST] = byDigest(IMAGES.nginx.ref);

const NAME = "shop-preview-pr-1";

/** The app's health path: nginx's welcome page. */
const HEALTH_PATH = "/index.html";

/**
 * Under Git for Windows the script's paths (`/d/…`) reach Docker converted, but not the paths in
 * containers (Caddy's configuration, the health path). Other shells ignore it.
 */
const ENV = { MSYS2_ARG_CONV_EXCL: `/etc/caddy;${HEALTH_PATH}` };

/**
 * The preview server of `plan` with the real edge, whose previews run the pinned image `ref`, with
 * `command` instead of the image's own when given; or with `project`, the image its jobs push.
 */
function previewHost(
  plan: DeployPlan,
  ref: string,
  command?: readonly string[],
  project?: Project,
) {
  const s =
    project === undefined
      ? new PreviewServer(plan, { real: true })
      : serverOf(project, { real: true });
  const edge = ["compose", "-p", "opscrew-edge", "-f", `${s.work}/srv/edge/compose.yaml`];
  /** The pinned images this test pulled, which it removes. */
  const pulled = [ref, IMAGES.caddy.ref, IMAGES.kamalProxy.ref, IMAGES.curl.ref].filter(
    (image) => docker("image", "inspect", image).status !== 0,
  );
  const edit = (file: string, change: (text: string) => string) => {
    const text = s.read(`${s.recipe}/${file}`) ?? "";
    const changed = change(text);
    expect(changed, file).not.toBe(text);
    s.write(`${s.recipe}/${file}`, changed);
  };
  if (project === undefined) {
    edit("settings.env", (text) =>
      text.replace(/^IMAGE_NAME=.*$/m, `IMAGE_NAME=${byDigest(ref)[0]}`),
    );
  }
  if (command !== undefined) {
    const line = `    command: ${JSON.stringify(command).replaceAll("$", () => "$$")}\n`;
    edit("template/compose.yaml", (text) => text.replace(/^ {2}app:\n/m, (app) => `${app}${line}`));
  }
  // A self-signed certificate in place of the Origin CA one the previews host plan installs.
  const key = generateP256().privateKey;
  const tls = `${s.work}/srv/edge/tls/${s.app}`;
  s.write(`${tls}/origin.pem`, selfSignedClientCertificate({ key, commonName: BASE, days: 1 }));
  s.write(`${tls}/origin.key`, key, 0o600);
  // The edge publishes on loopback ports only.
  edit("template/edge/compose.yaml", (text) =>
    text.replace(
      /- 80:80\n(\s+)- 443:443\n\s+- 443:443\/udp\n/,
      "- 127.0.0.1::80\n$1- 127.0.0.1::443\n",
    ),
  );
  return {
    s,
    edge,
    /** The ids of the containers, networks or volumes of the preview `name`. */
    left: (name: string, kind: "container" | "network" | "volume") =>
      docker(
        ...(kind === "container" ? ["ps", "-a"] : [kind, "ls"]),
        ...["-q", "--filter", `label=com.docker.compose.project=${name}`],
      ).out,
    remove() {
      if (existsSync(`${s.work}/srv/edge/compose.yaml`)) docker(...edge, "down", "--volumes");
      docker("network", "rm", "opscrew-edge");
      for (const image of pulled) docker("image", "rm", image);
      s.remove();
    },
  };
}

describe.skipIf(reason !== undefined)(
  "opscrew-preview on a real Docker (OPSCREW_DOCKER_TESTS=1)",
  () => {
    let host: ReturnType<typeof previewHost>;
    let s: PreviewServer;
    let edge: string[] = [];

    beforeAll(() => {
      const base = previewPlan({
        postgres: false,
        processes: false,
        release: "true",
        seed: "echo seeded",
      });
      host = previewHost(
        DeployPlanSchema.parse({
          ...base,
          app: { ...base.app, port: 8080, healthPath: HEALTH_PATH },
        }),
        IMAGES.nginx.ref,
      );
      ({ s, edge } = host);
    });

    afterAll(() => host?.remove(), 300_000);

    /** The preview's address, from the random part its `.preview` keeps. */
    const address = () => `pr-1-${s.previewFields(1).random}.${BASE}`;
    /** What the preview's per-app kamal-proxy serves for the preview's hostname, through the edge's network. */
    const served = () =>
      docker(
        ...edge,
        ...["exec", "-T", "caddy", "wget", "-qO-", "--header", `Host: ${address()}`],
        `http://${NAME}-kamal-proxy/`,
      ).out;
    const left = (kind: "container" | "network" | "volume") => host.left(NAME, kind);

    it("starts, updates, lists and removes a preview, and leaves nothing of it", () => {
      const up = s.run({
        key: `up 1 ${APP_IMAGE}@${DIGEST} ${commit("1")}`,
        stdin: "test-token",
        env: ENV,
      });
      expect(s.previewFields(1).random).toMatch(/^[a-z0-9]{10}$/);
      const first = address();
      expect(up, s.read(`${s.preview(1)}/up.log`)).toMatchObject({
        status: 0,
        stdout: `opscrew-preview: running ${first}\n`,
      });
      expect(served()).toContain("Welcome to nginx");
      // Caddy took the site with the certificate: it serves it for the address.
      const site = s.read(`${s.work}/srv/edge/sites/${NAME}.caddy`) ?? "";
      expect(site).toContain('X-Robots-Tag "noindex"');
      expect(site).toContain(`\n${first} {\n\ttls /etc/caddy/tls/shop-preview/origin.pem`);
      const caddy = docker(...edge, "ps", "-q", "caddy").out;
      expect(
        docker(
          ...["run", "--rm", "--network", `container:${caddy}`, IMAGES.curl.ref],
          ...["-sSk", "--resolve", `${first}:443:127.0.0.1`, `https://${first}/`],
        ).out,
      ).toContain("Welcome to nginx");
      expect(s.read(`${s.preview(1)}/.seeded`)).toBe("");
      expect(s.read(`${s.preview(1)}/up.log`)).toContain("seeded");

      const update = s.run({
        key: `up 1 ${APP_IMAGE}@${DIGEST} ${commit("2")}`,
        stdin: "test-token",
        env: ENV,
      });
      // At the same address.
      expect(update, s.read(`${s.preview(1)}/up.log`)).toMatchObject({
        status: 0,
        stdout: `opscrew-preview: running ${first}\n`,
      });
      expect(served()).toContain("Welcome to nginx");
      expect(left("container").split("\n")).toHaveLength(2);

      expect(s.run({ key: "list", env: ENV }).stdout).toMatch(
        new RegExp(
          `^1 running ${commit("2")} \\d+ \\d+ ${DIGEST} ${first.replaceAll(".", "\\.")}\nopscrew-preview: listed 1/3\n$`,
        ),
      );

      expect(s.run({ key: "down 1", env: ENV })).toMatchObject({
        status: 0,
        stdout: "opscrew-preview: removed 1\n",
      });
      expect(left("container")).toBe("");
      expect(left("network")).toBe("");
      expect(left("volume")).toBe("");
      expect(docker(...edge, "exec", "-T", "kamal-proxy", "kamal-proxy", "list").out).not.toContain(
        NAME,
      );
      expect(existsSync(`${s.work}/srv/edge/sites/${NAME}.caddy`)).toBe(false);
      expect(existsSync(s.preview(1))).toBe(false);
      expect(s.run({ key: "list", env: ENV }).stdout).toBe("opscrew-preview: listed 0/3\n");
    }, 600_000);
  },
);

/** Runs `statements` in the preview's own database, stopping at the first that fails. */
const psql = (...statements: string[]) =>
  ['psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q', ...statements.map((sql) => `-c "${sql}"`)].join(
    " ",
  );

/**
 * The database app's answer to a request: how often its release command and its seed ran, as its
 * own database has it.
 */
const STEPS = [
  `while IFS= read -r line; do [ "\${#line}" -gt 1 ] || break; done`,
  `said="$(psql "$DATABASE_URL" -Atc "select string_agg(kind || ' ' || n, ', ' order by kind) from (select kind, count(*) as n from steps group by kind) as each")"`,
  `printf 'HTTP/1.1 200 OK\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "\${#said}" "$said"`,
].join("; ");

describe.skipIf(reason !== undefined)(
  "opscrew-preview with a PostgreSQL on a real Docker (OPSCREW_DOCKER_TESTS=1)",
  () => {
    let host: ReturnType<typeof previewHost>;

    beforeAll(() => {
      const base = previewPlan({
        processes: false,
        release: psql(
          "create table if not exists steps(kind text)",
          "insert into steps values ('release')",
        ),
        seed: psql("insert into steps values ('seed')"),
      });
      host = previewHost(
        DeployPlanSchema.parse({ ...base, app: { ...base.app, port: 8080 } }),
        IMAGES.postgres.ref,
        ["nc", "-lk", "-p", "8080", "-e", "sh", "-c", STEPS],
      );
    });

    afterAll(() => host?.remove(), 300_000);

    it("releases before each version and seeds once, in a database of its own", () => {
      const { s, edge, left } = host;
      const name = "shop-preview-pr-2";
      const [image, digest] = byDigest(IMAGES.postgres.ref);
      const up = (version: string) => {
        const run = s.run({
          key: `up 2 ${image}@${digest} ${commit(version)}`,
          stdin: "test-token",
          env: ENV,
        });
        const log = s.read(`${s.preview(2)}/up.log`);
        expect(run, log).toMatchObject({
          status: 0,
          stdout: `opscrew-preview: running pr-2-${s.previewFields(2).random}.${BASE}\n`,
        });
      };
      const served = () =>
        docker(
          ...edge,
          ...["exec", "-T", "caddy", "wget", "-qO-", "--header"],
          `Host: pr-2-${s.previewFields(2).random}.${BASE}`,
          `http://${name}-kamal-proxy/`,
        ).out;

      up("1");
      expect(served()).toBe("release 1, seed 1");
      up("2");
      // The data stayed: the seed isn't run again.
      expect(served()).toBe("release 2, seed 1");

      expect(s.run({ key: "down 2", env: ENV })).toMatchObject({
        status: 0,
        stdout: "opscrew-preview: removed 2\n",
      });
      expect(left(name, "container")).toBe("");
      expect(left(name, "network")).toBe("");
      expect(left(name, "volume")).toBe("");
    }, 600_000);
  },
);

/** A registry that asks for a login, as GitLab's container registry does. */
const REGISTRY =
  "registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586";

describe.skipIf(reason !== undefined)(
  "a merge request's preview from a registry with a login, on a real Docker (OPSCREW_DOCKER_TESTS=1)",
  () => {
    let host: ReturnType<typeof previewHost> | undefined;
    let registry = "";
    /** What this test adds to Docker's images, which it removes. */
    const images: string[] = [];

    afterAll(() => {
      host?.remove();
      if (registry !== "") docker("rm", "-f", "-v", registry);
      for (const image of images) docker("image", "rm", "-f", image);
    }, 300_000);

    it("starts with the job's own token, never without it, and goes", () => {
      const entry = formatHtpasswdLine("gitlab-ci-token", hashBasicAuthPassword(JOB_TOKEN)).trim();
      // Pulled by itself first: `run` says so beside the container's id, which is read below.
      if (docker("image", "inspect", REGISTRY).status !== 0) images.push(REGISTRY);
      const pulled = docker("pull", "-q", REGISTRY);
      expect(pulled.status, pulled.out).toBe(0);
      const started = docker(
        ...["run", "-d", "-p", "127.0.0.1::5000", "-e", `LOGIN=${entry}`],
        ...["-e", "REGISTRY_AUTH=htpasswd", "-e", "REGISTRY_AUTH_HTPASSWD_REALM=test"],
        ...["-e", "REGISTRY_AUTH_HTPASSWD_PATH=/tmp/htpasswd", "--entrypoint", "sh", REGISTRY],
        ...[
          "-c",
          `printf '%s\\n' "$LOGIN" > /tmp/htpasswd; exec registry serve /etc/distribution/config.yml`,
        ],
      );
      expect(started.status, started.out).toBe(0);
      registry = started.out.split("\n").at(-1) ?? "";
      // Docker talks to a registry on this machine without TLS.
      const address = docker("port", registry, "5000/tcp").out.split("\n")[0] ?? "";
      expect(address).toMatch(/^127\.0\.0\.1:\d+$/);
      const base = gitlabPlan({
        postgres: false,
        release: "true",
        seed: null,
        registryHost: address,
      });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, port: 8080, healthPath: HEALTH_PATH },
        security: { ...base.security, imageScan: false },
      });
      const project: Project = {
        path: "Acme/web/shop",
        host: "gitlab.example.com",
        registry: address,
        plan,
      };
      const image = `${address}/acme/web/shop`;
      images.push(`${image}:mr-42`);
      host = previewHost(plan, IMAGES.nginx.ref, undefined, project);
      const { s, left } = host;
      s.write(`${s.work}/job/Dockerfile`, `FROM ${IMAGES.nginx.ref}\n`);
      const env = { ...ENV, REAL_LOGIN: "1" };
      const upLog = () => s.read(`${s.preview(42)}/up.log`);

      const up = runJob(s, project, "preview_up", { real: true, env });
      expect(up.status, `${up.stdout}\n${up.stderr}\n${upLog()}`).toBe(0);
      expect(upLog()).toContain("Login Succeeded");
      const { random, digest } = s.previewFields(42);
      images.push(`${image}@${digest}`);
      expect(up.log).toContain(`up 42 ${image}@${digest} `);
      expect(JSON.parse(s.read(`${up.job}/opscrew-preview.json`) ?? "")).toMatchObject({
        url: `https://pr-42-${random}.${BASE}`,
        state: "running",
        mr: 42,
      });
      const name = "shop-preview-pr-42";
      expect(
        docker(
          ...[...host.edge, "exec", "-T", "caddy", "wget", "-qO-", "--header"],
          `Host: pr-42-${random}.${BASE}`,
          `http://${name}-kamal-proxy/`,
        ).out,
      ).toContain("Welcome to nginx");

      // The registry takes no other token: the server's login is what the pull works with.
      expect(
        s.run({ key: `up 43 ${image}@${digest} ${commit("c")}`, stdin: "another-token", env }),
      ).toMatchObject({ status: 4, stdout: "opscrew-preview: failed pull\n" });
      expect(s.run({ key: "down 43", env }).status).toBe(0);

      const down = runJob(s, project, "preview_down", { real: true, env });
      expect(down.status, `${down.stdout}\n${down.stderr}`).toBe(0);
      for (const kind of ["container", "network", "volume"] as const) {
        expect(left(name, kind)).toBe("");
      }
      expect(s.run({ key: "list", env }).stdout).toBe("opscrew-preview: listed 0/3\n");
    }, 600_000);
  },
);
