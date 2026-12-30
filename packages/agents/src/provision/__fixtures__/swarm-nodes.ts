/**
 * A real, throwaway Docker Swarm of two nodes for the container tests, each a Docker of its own in a
 * container of this computer's Docker (never this Docker's own Swarm), and a private registry that
 * answers as `ghcr.io` with a certificate the nodes trust and a login only the test knows. The app's
 * image is PostgreSQL's with a few lines of shell: it writes each start to the database and answers
 * every request with its version. Tests only.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RemoteExec } from "@opscrew/contracts";
import { IMAGES } from "@opscrew/iac-templates";

export const MINUTES = 60_000;
/** A companion the release command needs (`app.dependsOn`), which {@link RELEASE} asks for its port. */
export const COMPANION = "box";
export const RELEASE = `env COMPANION=${COMPANION} sh /app/migrate.sh`;
const [, repository = "", tag = "", digest = ""] =
  /^([^:]+):([^@]+)@(.+)$/.exec(IMAGES.valkey.ref) ?? [];
export const COMPANIONS = [
  {
    name: COMPANION,
    image: { repository, tag, digest },
    memoryMb: 64,
    // As the image's own user: its start script can't change to it without capabilities.
    user: "999:1000",
    healthCheck: { command: ["valkey-cli", "ping"] },
  },
];
/**
 * A seed for previews of the app: fails for the version `bad-seed`; otherwise writes itself to the
 * app's table.
 */
export const SEED = `test "$VERSION" != bad-seed && psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qc "insert into starts(kind, version, login) values ('seed', '$VERSION', current_user)"`;
const REGISTRY = "registry:3.0.0";
/** The registry's certificate is good for the names below it too, for other servers of a test. */
export const TEST_DOMAIN = "example.test";
const LOGIN = "opscrew-test";

/**
 * The app's start: waits for the database, writes the start there, then answers requests. The version
 * `broken` never starts. Without a database it only answers.
 */
const WEB = `set -eu
[ "$VERSION" != broken ] || exit 1
[ -n "\${DATABASE_URL:-}" ] || exec nc -lk -p "$PORT" -e /app/answer.sh
until psql "$DATABASE_URL" -qc "select 1 from starts limit 1" >/dev/null 2>&1 || psql "$DATABASE_URL" -qc "$STARTS" 2>/dev/null; do sleep 1; done
psql "$DATABASE_URL" -qc "insert into starts(kind, version, login) values ('web', '$VERSION', current_user)"
exec nc -lk -p "$PORT" -e /app/answer.sh
`;
/**
 * The release command: needs {@link COMPANION} up at its first try when {@link RELEASE} names it,
 * makes the table the app writes to, as the app's own login can't, and writes itself there. The version `bad-release` fails after that; a `slow-…` one works on for a minute and
 * then writes that it is done.
 */
const MIGRATE = `set -eu
echo "migrating to $VERSION"
[ -z "\${COMPANION:-}" ] || nc -z -w 5 "$COMPANION" 6379 || { echo "no $COMPANION" >&2; exit 9; }
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qc "$STARTS"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qc "insert into starts(kind, version, login) values ('release', '$VERSION', current_user)"
if [ "$VERSION" = bad-release ]; then echo "column exists" >&2; exit 3; fi
case "$VERSION" in slow-*)
  sleep 60
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qc "insert into starts(kind, version, login) values ('migrated', '$VERSION', current_user)" ;;
esac
`;
const ANSWER = `#!/bin/sh
while IFS= read -r line; do [ "\${#line}" -gt 1 ] || break; done
printf 'HTTP/1.1 200 OK\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "\${#VERSION}" "$VERSION"
`;
const DOCKERFILE = `FROM ${IMAGES.postgres.ref}
ARG VERSION
ENV VERSION=$VERSION
ENV STARTS="create table if not exists starts(kind text, version text, login text, at timestamptz default clock_timestamp())"
COPY --chmod=755 web.sh migrate.sh answer.sh /app/
USER postgres
ENTRYPOINT []
CMD ["sh", "/app/web.sh"]
`;

/** Runs `docker` on this computer; a failure shows the command's end, never its input. */
function docker(args: readonly string[], input?: string): string {
  const run = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 10 * MINUTES,
    ...(input === undefined ? {} : { input }),
  });
  if (run.status !== 0) {
    throw new Error(
      `docker ${args.slice(0, 4).join(" ")} failed (exit ${run.status}): ${run.stderr.slice(-800)}`,
    );
  }
  return run.stdout.trim();
}

export interface SwarmNodes {
  /** The network of this computer's Docker that the nodes and the registry are on. */
  network: string;
  /** The nodes' containers on this computer, the manager first. */
  names: readonly [string, string];
  /** The registry's certificate and key, as files on this computer. */
  certificate: { cert: string; key: string };
  /**
   * Starts a container beside the nodes, not on the Swarm, with `files` (path on this computer by path
   * in it) put into it first. Answers its name; `remove` removes it.
   */
  beside(
    name: string,
    options: readonly string[],
    image: string,
    command: readonly string[],
    files?: Readonly<Record<string, string>>,
  ): string;
  /** Runs `command` in a shell of the node or container `name`; throws when it fails. */
  shell(name: string, command: string, input?: string): string;
  /** Pulls the registry's `image` on both nodes, for a deploy without the registry's login. */
  pull(image: string): void;
  /** Pulls the public `image` of the real `ghcr.io`, whose name is the registry's here, on both nodes. */
  pullPublic(image: string): Promise<void>;
  /** The manager's container on this computer. */
  managerName: string;
  /** The manager's shell, as OpsCrew's SSH login gets it. */
  manager: RemoteExec;
  /** Runs `docker` on the manager. */
  onManager(...args: string[]): string;
  /** Logs the manager's Docker in to the registry, as its user would. */
  login(): void;
  /** Builds the app's `version` on the worker, pushes it and answers its reference by digest. */
  build(version: string): string;
  /** What the site answers on the manager's port 80, or `undefined`. */
  site(): string | undefined;
  /** The rows of the query `sql` in the app's database. */
  query(stack: string, sql: string): string;
  /** The containers of `stack` on both nodes, stopped ones too: `<node> <name> <status>`. */
  containersOf(stack: string): string[];
  /** The node each running task of `service` is on, by the node's name. */
  nodesOf(service: string): string[];
  /** This computer's address of the manager's `port`, which {@link SwarmNodesOptions} names. */
  addressOf(port: number): string;
  remove(): Promise<void>;
}

/** Waits until `probe` answers something, at most `minutes`. */
export async function until<T>(
  what: string,
  probe: () => T | undefined,
  minutes = 5,
): Promise<T> {
  const deadline = Date.now() + minutes * MINUTES;
  for (;;) {
    let value: T | undefined;
    try {
      value = probe();
    } catch {
      value = undefined;
    }
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(1_000);
  }
}

export interface SwarmNodesOptions {
  /** Ports of the manager to reach from this computer, on 127.0.0.1 only. */
  publish?: readonly number[];
  /** One more login of the registry, beside the test's own. */
  reader?: { user: string; password: string };
}

/** Starts the registry and the two nodes and joins them. */
export async function swarmNodes(options: SwarmNodesOptions = {}): Promise<SwarmNodes> {
  const run = `opscrew-619-${randomBytes(4).toString("hex")}`;
  const names = { registry: `${run}-registry`, manager: `${run}-manager`, worker: `${run}-worker` };
  const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-nodes-"));
  const password = randomBytes(18).toString("hex");
  const made: string[] = [];
  const remove = async () => {
    for (const name of made) spawnSync("docker", ["rm", "--force", "--volumes", name]);
    spawnSync("docker", ["network", "rm", run]);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    docker(["network", "create", run]);
    const files = {
      "make.sh": `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=ghcr.io -addext subjectAltName=DNS:ghcr.io,DNS:*.${TEST_DOMAIN} -keyout /srv/key.pem -out /srv/cert.pem 2>/dev/null`,
      "web.sh": WEB,
      "migrate.sh": MIGRATE,
      "answer.sh": ANSWER,
      Dockerfile: DOCKERFILE,
    };
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
    // The certificate, made in a container, then copied out of it.
    const keys = `${run}-keys`;
    made.push(keys);
    docker(["create", "--name", keys, "--entrypoint", "sh", IMAGES.dockerDind.ref, "/make.sh"]);
    docker(["cp", join(dir, "make.sh"), `${keys}:/make.sh`]);
    docker(["start", "--attach", keys]);
    for (const file of ["cert.pem", "key.pem"]) docker(["cp", `${keys}:/srv/${file}`, join(dir, file)]);
    const logins = [{ user: LOGIN, password }, ...(options.reader ? [options.reader] : [])].map(
      (login) => {
        const hash = docker(
          ["run", "--rm", "--interactive", IMAGES.caddy.ref, "caddy", "hash-password"],
          `${login.password}\n${login.password}\n`,
        );
        return `${login.user}:${hash.split("\n").pop()}\n`;
      },
    );
    await writeFile(join(dir, "htpasswd"), logins.join(""));

    made.push(names.registry);
    const settings = {
      REGISTRY_HTTP_ADDR: ":443",
      REGISTRY_HTTP_TLS_CERTIFICATE: "/cert.pem",
      REGISTRY_HTTP_TLS_KEY: "/key.pem",
      REGISTRY_AUTH: "htpasswd",
      REGISTRY_AUTH_HTPASSWD_REALM: "test",
      REGISTRY_AUTH_HTPASSWD_PATH: "/htpasswd",
    };
    docker([
      ...["create", "--name", names.registry, "--network", run, "--network-alias", "ghcr.io"],
      ...Object.entries(settings).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      REGISTRY,
    ]);
    for (const file of ["cert.pem", "key.pem", "htpasswd"]) {
      docker(["cp", join(dir, file), `${names.registry}:/${file}`]);
    }
    docker(["start", names.registry]);

    for (const node of [names.manager, names.worker]) {
      made.push(node);
      docker([
        ...["create", "--name", node, "--hostname", node, "--privileged", "--memory", "4g"],
        ...(node === names.manager
          ? (options.publish ?? []).flatMap((port) => ["--publish", `127.0.0.1::${port}`])
          : []),
        ...["--network", run, "--entrypoint", "sh", IMAGES.dockerDind.ref, "-c"],
        "cat /registry.pem >> /etc/ssl/certs/ca-certificates.crt && exec dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock",
      ]);
      docker(["cp", join(dir, "cert.pem"), `${node}:/registry.pem`]);
      docker(["start", node]);
    }
    const on = (node: string, args: readonly string[], input?: string) =>
      docker(["exec", ...(input === undefined ? [] : ["--interactive"]), node, ...args], input);
    for (const node of [names.manager, names.worker]) {
      await until(`Docker on ${node}`, () => on(node, ["docker", "info", "--format", "{{.ID}}"]), 2);
    }
    const address = on(names.manager, ["hostname", "-i"]).split(/\s+/)[0] ?? "";
    on(names.manager, ["docker", "swarm", "init", "--advertise-addr", address]);
    const token = on(names.manager, ["docker", "swarm", "join-token", "--quiet", "worker"]);
    on(names.worker, ["docker", "swarm", "join", "--token", token, `${address}:2377`]);

    // The build's own login, in a folder of its own: the nodes' Docker has none.
    const builder = ["docker", "--config", "/srv/builder"];
    const signIn = (node: string, command: string[]) =>
      on(node, [...command, "login", "ghcr.io", "--username", LOGIN, "--password-stdin"], password);
    signIn(names.worker, builder);
    on(names.worker, ["mkdir", "-p", "/srv/app"]);
    for (const file of ["Dockerfile", "web.sh", "migrate.sh", "answer.sh"]) {
      docker(["cp", join(dir, file), `${names.worker}:/srv/app/${file}`]);
    }

    const onManager = (...args: string[]) => on(names.manager, ["docker", ...args]);
    return {
      network: run,
      names: [names.manager, names.worker],
      certificate: { cert: join(dir, "cert.pem"), key: join(dir, "key.pem") },
      beside(name, options, image, command, files = {}) {
        const container = `${run}-${name}`;
        made.push(container);
        docker(["create", "--name", container, "--network", run, ...options, image, ...command]);
        for (const [to, from] of Object.entries(files)) docker(["cp", from, `${container}:${to}`]);
        docker(["start", container]);
        return container;
      },
      shell: (name, command, input) => on(name, ["sh", "-c", command], input),
      pull(image) {
        for (const node of [names.manager, names.worker]) {
          signIn(node, builder);
          on(node, [...builder, "pull", "--quiet", image]);
        }
      },
      async pullPublic(image) {
        const { address } = await lookup("ghcr.io", { family: 4 });
        for (const node of [names.manager, names.worker]) {
          on(node, ["sh", "-c", `cp /etc/hosts /hosts && echo '${address} ghcr.io' >> /etc/hosts`]);
          // Docker reads the file again after 5 seconds.
          await sleep(6_000);
          try {
            on(node, ["docker", "--config", "/srv/none", "pull", "--quiet", image]);
          } finally {
            on(node, ["sh", "-c", "cat /hosts > /etc/hosts"]);
          }
        }
        await sleep(6_000);
      },
      managerName: names.manager,
      manager: {
        host: "203.0.113.10",
        // Not `spawnSync`: two deploys at once must really run at once.
        run: (command, options) =>
          new Promise((resolve) => {
            const args = ["exec", "--interactive", names.manager, "sh", "-c", command];
            const child = spawn("docker", args, { timeout: options?.timeoutMs ?? 5 * MINUTES });
            const said = { stdout: "", stderr: "" };
            child.stdout.setEncoding("utf8").on("data", (text) => (said.stdout += text));
            child.stderr.setEncoding("utf8").on("data", (text) => (said.stderr += text));
            child.on("close", (status) =>
              resolve({ exitCode: status ?? 1, ...said, timedOut: status === null }),
            );
            // A script that refuses reads no input.
            child.stdin.on("error", () => undefined).end(String(options?.input ?? ""));
          }),
      },
      onManager,
      login: () => void signIn(names.manager, ["docker"]),
      build(version) {
        const name = `ghcr.io/acme/shop:${version}`;
        const make = ["build", "--quiet", "--build-arg", `VERSION=${version}`, "--tag", name];
        on(names.worker, [...builder, ...make, "/srv/app"]);
        on(names.worker, [...builder, "push", "--quiet", name]);
        const format = "{{index .RepoDigests 0}}";
        const digest = on(names.worker, ["docker", "image", "inspect", "--format", format, name]);
        // So that the worker has to pull it, with the login the deploy hands on.
        on(names.worker, ["docker", "image", "rm", name]);
        return digest;
      },
      site() {
        const get = ["wget", "-qO-", "-T", "5", "http://127.0.0.1/api/health"];
        const answer = spawnSync("docker", ["exec", names.manager, ...get], { encoding: "utf8" });
        return answer.status === 0 ? answer.stdout : undefined;
      },
      query(stack, sql) {
        const filter = `label=com.docker.swarm.service.name=${stack}_db`;
        const id = onManager("ps", "--quiet", "--filter", filter).split("\n")[0] ?? "";
        const psql = 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$0"';
        return onManager("exec", id, "sh", "-c", psql, sql);
      },
      containersOf(stack) {
        const filter = `label=com.docker.stack.namespace=${stack}`;
        const list = ["ps", "--all", "--filter", filter, "--format", "{{.Names}} {{.Status}}"];
        return [names.manager, names.worker].flatMap((node) =>
          on(node, ["docker", ...list])
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => `${node.slice(run.length + 1)} ${line}`),
        );
      },
      nodesOf(service) {
        const running = ["--filter", "desired-state=running", "--format", "{{.Node}}"];
        return onManager("service", "ps", ...running, service)
          .split("\n")
          .filter((node) => node !== "")
          .map((node) => node.slice(run.length + 1));
      },
      addressOf: (port) => docker(["port", names.manager, `${port}/tcp`]).split("\n")[0] ?? "",
      remove,
    };
  } catch (error) {
    await remove();
    throw error;
  }
}
