// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * An app's server for the release tests on Docker: a Docker in a container, with a deploy user, the
 * app's folder on a small ext4 disk of its own, the deploy secrets in their store, and Debian's and
 * Ubuntu's `sh` (dash).
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type DeployPlan, snapshotsOn } from "@opscrew/plan-schema";
import { docker, hasImage } from "../../__fixtures__/docker";
import { serviceSpec } from "../../catalog";
import { IMAGES } from "../../pins";
import { snapshotScript } from "../../workflow/snapshot-script";

/** Docker with its classic image store, and with containerd's (the default of a new Docker 29). */
export const SERVERS = [
  ["28", IMAGES.dockerDind.ref],
  ["29", "docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c"],
] as const;

/** What `opscrew provision` leaves on the server, with the app's folder on a disk of 3 GB. */
const setup = (app: string) => `set -eu
apk add -q --no-cache bash dash curl flock git util-linux-misc coreutils e2fsprogs
ln -sf "$(command -v dash)" /bin/sh
adduser -D deploy
addgroup deploy docker
mkdir -p ${app} /srv/edge/sites
truncate -s 3G /disk.img
mkfs.ext4 -q /disk.img
loop="$(losetup -f)"
[ -b "$loop" ] || mknod "$loop" b 7 "\${loop#/dev/loop}"
mount -o loop /disk.img ${app}
store=${app}/.deploy-secrets
mkdir -m 700 "$store-1"
printf 'APP_MODE=prod\\n' > "$store-1/OPSCREW_APP_ENV"
cat > "$store-1/OPSCREW_SERVICE_DB_ENV"
printf 'id=%s\\nnames=OPSCREW_APP_ENV OPSCREW_SERVICE_DB_ENV\\n' abcdefgh12345678 > "$store-1/version"
chmod 600 "$store-1"/*
ln -s .deploy-secrets-1 "$store"
: > "$store.lock"
chown -Rh deploy:deploy /srv/apps /srv/edge
`;

/** An app that answers its health check with its version, or with 404. */
export function dockerfile(version: string, healthy: boolean): string {
  const start = [
    "#!/bin/sh",
    "mkdir -p /www/api",
    ...(healthy ? [`echo ${version} > /www/api/health`] : []),
    'exec httpd -f -p "${PORT:-3000}" -h /www',
  ].join("\n");
  return [
    `FROM ${IMAGES.busybox.ref}`,
    `RUN echo ${Buffer.from(`${start}\n`).toString("base64")} | base64 -d > /start.sh && chmod 755 /start.sh`,
    'ENTRYPOINT ["/bin/sh", "-c"]',
    'CMD ["exec /start.sh"]',
    "",
  ].join("\n");
}

const pulled: string[] = [];
const made: string[] = [];

/** One server with `plan`'s app folder, and the password of its database. */
export interface ReleaseServer {
  name: string;
  password: string;
  /** Runs `script` as root. */
  root(script: string, input?: string): string;
  /** Runs `script` as root in the app's folder. */
  app(script: string): string;
  /** Writes `snapshot.sh` as `opscrew provision` does for `plan`; nothing without release snapshots. */
  provision(plan: DeployPlan): void;
}

/** Starts the server `name` from Docker's `image` and sets it up for `plan`, which has a database. */
export async function releaseServer(
  name: string,
  image: string,
  plan: DeployPlan,
): Promise<ReleaseServer> {
  const folder = `/srv/apps/${plan.app.name}`;
  if (!hasImage(image)) {
    docker(["pull", "-q", image]);
    pulled.push(image);
  }
  made.push(name);
  docker(["run", "-d", "--privileged", "-e", "DOCKER_TLS_CERTDIR=", "--name", name, image]);
  const root = (script: string, input = "") =>
    docker(["exec", "-i", name, "sh", "-c", script], { input });
  for (let n = 0; ; n++) {
    const up = spawnSync("docker", ["exec", name, "docker", "info"], { stdio: "ignore" });
    if (up.status === 0) break;
    if (n > 60) throw new Error(docker(["logs", name]));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  const password = randomBytes(16).toString("hex");
  const [service] = plan.services;
  if (service === undefined) throw new Error("The plan has no database.");
  const database = serviceSpec(service.kind).environment({
    plan,
    service,
    secretRef: () => password,
  });
  root(
    setup(folder),
    Object.entries(database)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
  const provision = (of: DeployPlan) => {
    if (!snapshotsOn(of)) return;
    root(
      `cat > ${folder}/snapshot.sh && chown deploy:deploy ${folder}/snapshot.sh`,
      `${snapshotScript(of).join("\n")}\n`,
    );
  };
  provision(plan);
  return { name, password, root, provision, app: (script) => root(`cd ${folder} && ${script}`) };
}

/** Removes the servers with their volumes, and the images that were pulled for them. */
export function removeReleaseServers(): void {
  for (const name of made.splice(0)) {
    spawnSync("docker", ["rm", "-f", "-v", name], { stdio: "ignore" });
  }
  for (const ref of pulled.splice(0)) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
}
