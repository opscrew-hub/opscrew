// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * `opscrew/runtime/release.sh` (feature 123, D4) on a server of its own: a Docker in a container,
 * with a deploy user, the app's folder on a small ext4 disk, the deploy secrets in their store,
 * Debian's and Ubuntu's `sh` (dash) and no registry at all. An app with PostgreSQL is released as
 * that user, each version built there without a name, as `opscrew release` leaves it:
 * - a first release, and a second one, which takes a snapshot first and keeps the version before it
 *   through `docker image prune`;
 * - a version that doesn't start: the release fails and the one before it serves;
 * - a held app (a restore's marker): nothing changes;
 * - two releases at once: one goes through, the other is refused and changes nothing, and the
 *   images of the versions before the previous one go;
 * - a rollback to the previous version;
 * - a full disk: refused with the running version's files whole, and the next release works.
 *
 * Once with Docker's classic image store and once with containerd's (the default of a new Docker
 * 29), where an image's id is another digest.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1. It removes its containers with their volumes, and the
 * images it pulled.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { serviceSpec } from "../catalog";
import { IMAGES } from "../pins";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { withBuild } from "../workflow/__fixtures__/plans";
import { skipReason, write } from "../workflow/__fixtures__/sh";
import { snapshotScript } from "../workflow/snapshot-script";
import { RELEASE_BUSY_CODE, releaseScriptPath, renderReleaseScript } from "./index";
import { LOCAL_MARK, localImageBase } from "./local-image";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the releases on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
/** Docker with its classic image store, and with containerd's. */
const SERVERS = [
  ["28", IMAGES.dockerDind.ref],
  ["29", "docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c"],
] as const;
const nameOf = (version: string) => `opscrew-release-${version}-${RUN}`;
const pulled: string[] = [];
const dirs: string[] = [];

const base = withBuild(testPlan(), "generated-dockerfile", { language: "node", version: "22" });
const plan = DeployPlanSchema.parse({
  ...base,
  app: { ...base.app, build: { ...base.app.build, probe: "wget" } },
  environment: { deploySource: { from: "main" }, runner: "none", secrets: "server" },
});
const APP = `/srv/apps/${plan.app.name}`;

/** What `opscrew provision` leaves on the server, with the app's folder on a disk of 3 GB. */
const SETUP = `set -eu
apk add -q --no-cache dash curl flock util-linux-misc coreutils e2fsprogs
ln -sf "$(command -v dash)" /bin/sh
adduser -D deploy
addgroup deploy docker
mkdir -p ${APP} /srv/edge/sites
truncate -s 3G /disk.img
mkfs.ext4 -q /disk.img
loop="$(losetup -f)"
[ -b "$loop" ] || mknod "$loop" b 7 "\${loop#/dev/loop}"
mount -o loop /disk.img ${APP}
store=${APP}/.deploy-secrets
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
function dockerfile(version: string, healthy: boolean): string {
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

afterAll(() => {
  for (const [version] of SERVERS) {
    spawnSync("docker", ["rm", "-f", "-v", nameOf(version)], { stdio: "ignore" });
  }
  for (const ref of pulled) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 120_000);

describe.skipIf(reason !== undefined)("release.sh on a server", () => {
  it.each(SERVERS)(
    "releases, refuses, goes back and rolls back (Docker %s)",
    {
      timeout: 1_500_000,
    },
    async (version, image) => {
      const server = nameOf(version);
      if (!hasImage(image)) {
        docker(["pull", "-q", image]);
        pulled.push(image);
      }
      docker(["run", "-d", "--privileged", "-e", "DOCKER_TLS_CERTDIR=", "--name", server, image]);
      const root = (script: string, input = "") =>
        docker(["exec", "-i", server, "sh", "-c", script], { input });
      for (let n = 0; ; n++) {
        const up = spawnSync("docker", ["exec", server, "docker", "info"], { stdio: "ignore" });
        if (up.status === 0) break;
        if (n > 60) throw new Error(docker(["logs", server]));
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
        SETUP,
        Object.entries(database)
          .map(([name, value]) => `${name}=${value}\n`)
          .join(""),
      );
      root(
        `cat > ${APP}/snapshot.sh && chown deploy:deploy ${APP}/snapshot.sh`,
        `${snapshotScript(plan).join("\n")}\n`,
      );

      const dir = mkdtempSync(join(tmpdir(), `opscrew-release-${RUN}-`));
      dirs.push(dir);
      const ctx = testContext();
      for (const file of [
        renderCompose(plan),
        ...renderRuntimeFiles(plan),
        ...renderEdgeSite(plan, ctx),
        renderReleaseScript(plan, ctx),
      ]) {
        write(join(dir, file.path), file.content);
      }

      const build = (name: string, healthy = true) => {
        const label = `dev.opscrew.commit=${randomBytes(20).toString("hex")}`;
        const built = docker(
          ["exec", "-i", "-u", "deploy", server, "docker", "build", "-q", "--label", label, "-"],
          { input: dockerfile(name, healthy) },
        );
        return root(`docker image inspect --format '{{.Id}}' ${built}`);
      };
      const said: string[] = [];
      let releases = 0;
      /** One run of the script, from a folder with the files of its commit, as `opscrew release`. */
      const release = async (id: string, mode: "deploy" | "rollback" = "deploy") => {
        const folder = `/home/deploy/release-${++releases}`;
        docker(["cp", "-q", dir, `${server}:${folder}`]);
        root(`chown -R deploy:deploy ${folder}`);
        const args = ["exec", "-u", "deploy", server, "sh", `${folder}/${releaseScriptPath(plan)}`];
        const child = spawn("docker", [...args, mode, id]);
        let output = "";
        child.stdout.on("data", (data) => {
          output += data;
        });
        child.stderr.on("data", (data) => {
          output += data;
        });
        const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
        said.push(output);
        // Nothing of the run stays beside the commit's files.
        expect(root(`ls -A ${folder}`)).toBe("opscrew");
        return { status, output };
      };
      const local = (id: string) =>
        `${localImageBase(plan)}${LOCAL_MARK}${id.slice("sha256:".length)}`;
      const app = (command: string) => root(`cd ${APP} && ${command}`);
      const has = (id: string) =>
        spawnSync("docker", ["exec", server, "docker", "image", "inspect", id], { stdio: "ignore" })
          .status === 0;
      const serves = (id: string, name: string) => {
        const container = app("docker compose ps -q app");
        expect(root(`docker inspect --format '{{.Config.Image}}' ${container}`)).toBe(local(id));
        expect(app("grep ^APP_IMAGE= .env")).toBe(`APP_IMAGE=${local(id)}`);
        expect(app("docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health")).toBe(
          name,
        );
      };
      const files = () => app("sha256sum compose.yaml app.env db.env .env");

      const v1 = build("v1");
      const first = await release(v1);
      expect(first.status, first.output).toBe(0);
      expect(first.output).toMatch(new RegExp(`^opscrew-deployed: prod [0-9a-f]{40} ${v1}$`, "m"));
      serves(v1, "v1");

      const v2 = build("v2");
      const second = await release(v2);
      expect(second.status, second.output).toBe(0);
      serves(v2, "v2");
      expect(app("ls .snapshots")).toContain(v1.slice("sha256:".length));
      root("docker image prune -f");
      expect(has(v1), "the previous version's image").toBe(true);

      const v3 = build("v3", false);
      const broken = await release(v3);
      expect(broken.status, broken.output).not.toBe(0);
      expect(broken.output).toContain("did not pass its health check");
      expect(broken.output).not.toMatch(/^opscrew-deployed: prod [0-9a-f]{40} /m);
      serves(v2, "v2");
      expect(has(v1)).toBe(true);

      const v4 = build("v4");
      const before = files();
      app("echo restore > .snapshots/.held && chown deploy:deploy .snapshots/.held");
      const held = await release(v4);
      expect(held.status, held.output).not.toBe(0);
      expect(held.output).toContain("a restore holds the app");
      expect(files()).toBe(before);
      serves(v2, "v2");
      app("rm .snapshots/.held");

      const v5 = build("v5");
      const both = await Promise.all([release(v4), release(v5)]);
      const [won, lost] = both[0].status === 0 ? [v4, v5] : [v5, v4];
      const refused = both[won === v4 ? 1 : 0];
      expect(both.map((one) => one.status).sort(), said.slice(-2).join("\n")).toEqual([
        0,
        RELEASE_BUSY_CODE,
      ]);
      expect(refused?.output).toContain("Another release of shop is running on the server");
      const wonName = won === v4 ? "v4" : "v5";
      serves(won, wonName);
      expect(has(v2), "the previous version's image").toBe(true);
      expect([has(v1), has(v3)], "older versions' images").toEqual([false, false]);

      const back = await release(v2, "rollback");
      expect(back.status, back.output).toBe(0);
      serves(v2, "v2");
      expect(has(won)).toBe(true);
      const again = await release(v2, "rollback");
      expect(again.status).not.toBe(0);
      expect(again.output).toContain("The server already runs this version");

      const whole = files();
      docker([
        ...["exec", "-u", "deploy", "-w", APP, server, "sh", "-c"],
        "fallocate -l \"$(($(df -Pk . | awk 'NR == 2 { print $4 }') - 64))K\" fill; dd if=/dev/zero of=rest bs=1k 2> /dev/null || true",
      ]);
      expect(app("df -Pk . | awk 'NR == 2 { print $4 }'")).toBe("0");
      const full = await release(lost);
      expect(full.status, full.output).not.toBe(0);
      expect(full.output).toContain("The disk of the app's server is full");
      expect(files()).toBe(whole);
      serves(v2, "v2");
      app("rm fill rest");
      const after = await release(lost);
      expect(after.status, after.output).toBe(0);
      serves(lost, lost === v4 ? "v4" : "v5");

      for (const output of said) expect(output).not.toContain(password);
    },
  );
});
