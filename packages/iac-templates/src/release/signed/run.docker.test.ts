// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * `release-signed.sh` (feature 123, T12310) on a server of its own: a Docker in a container, where the
 * signed commits are in the app's repository, as the server's program hands them over, and the lock is
 * held, as the program holds it:
 * - a public build value that the server doesn't have: nothing is built;
 * - a first version and a second one, built within the limits it is given, with the build secret of the
 *   server's store, which is in no log;
 * - a rollback, which starts the image that is still there;
 * - a version that doesn't start, a build that needs more memory and one that takes longer than it may:
 *   the running version stays.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1. It removes its container, and the image it pulled.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../../__fixtures__/docker";
import { testContext, testPlan } from "../../__fixtures__/plans";
import { IMAGES } from "../../pins";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../../runtime";
import { renderWorkflowFiles } from "../../workflow";
import { withBuild } from "../../workflow/__fixtures__/plans";
import { skipReason, write } from "../../workflow/__fixtures__/sh";
import { LOCAL_MARK, localImageBase, RELEASE_HOME } from "../local-image";
import { HISTORY } from "../repository";
import { releaseFollowScript, releaseRepositoryScript } from "../run";
import { BUILD_VALUES, renderSignedRunScript, signedRunPath } from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the signed run on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const SERVER = `opscrew-signed-run-${RUN}`;
/** With containerd's image store, the default of a new Docker. */
const IMAGE =
  "docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c";
const pulled: string[] = [];
const dirs: string[] = [];

/** A public key as `ssh-keygen` writes it; nothing here is signed with it. */
const KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  randomBytes(32),
]).toString("base64")}`;
const base = withBuild(testPlan(), "own-dockerfile", { language: "node", version: "22" });
const plan: DeployPlan = DeployPlanSchema.parse({
  ...base,
  services: [],
  security: { ...base.security, imageScan: false },
  app: {
    ...base.app,
    build: { ...base.app.build, probe: "wget" },
    env: [
      { name: "SESSION_SECRET", secret: true, source: "generated" },
      { name: "VITE_API_URL", secret: false, source: "user" },
      { name: "NPM_TOKEN", secret: true, buildSecret: true, source: "user" },
    ],
  },
  environment: {
    deploySource: { from: "main" },
    runner: "none",
    secrets: "server",
    signedReleases: { keys: [{ name: "laptop", publicKey: KEY }] },
  },
});
const APP = `/srv/apps/${plan.app.name}`;
const HOME = `${APP}/${RELEASE_HOME}`;

const SETUP = `set -eu
apk add -q --no-cache dash git curl flock util-linux-misc coreutils
ln -sf "$(command -v dash)" /bin/sh
adduser -D deploy
addgroup deploy docker
mkdir -p ${APP} /srv/edge/sites
store=${APP}/.deploy-secrets
mkdir -m 700 "$store-1"
IFS= read -r session
IFS= read -r token
printf 'SESSION_SECRET=%s\\n' "$session" > "$store-1/OPSCREW_APP_ENV"
printf 'NPM_TOKEN=%s\\n' "$token" > "$store-1/OPSCREW_BUILD_SECRETS"
printf 'id=%s\\nnames=OPSCREW_APP_ENV OPSCREW_BUILD_SECRETS\\n' abcdefgh12345678 > "$store-1/version"
chmod 600 "$store-1"/*
ln -s .deploy-secrets-1 "$store"
: > "$store.lock"
chown -Rh deploy:deploy /srv/apps /srv/edge
`;

/** An app that answers its health check with its version, or with 404. */
function dockerfile(build = "true", healthy = true): string {
  const start = [
    "#!/bin/sh",
    "mkdir -p /www/api",
    ...(healthy ? ["cp /version /www/api/health"] : []),
    'exec httpd -f -p "${PORT:-3000}" -h /www',
  ].join("\n");
  return [
    `FROM ${IMAGES.busybox.ref}`,
    "ARG VITE_API_URL",
    'RUN --mount=type=secret,id=NPM_TOKEN echo "The token is $(cat /run/secrets/NPM_TOKEN)." && echo "$VITE_API_URL" > /api',
    `RUN ${build}`,
    "COPY version /version",
    `RUN echo ${Buffer.from(`${start}\n`).toString("base64")} | base64 -d > /start.sh && chmod 755 /start.sh`,
    'ENTRYPOINT ["/bin/sh", "-c"]',
    'CMD ["exec /start.sh"]',
    "",
  ].join("\n");
}

afterAll(() => {
  spawnSync("docker", ["rm", "-f", "-v", SERVER], { stdio: "ignore" });
  for (const ref of pulled) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 120_000);

describe.skipIf(reason !== undefined)("release-signed.sh on a server (123)", () => {
  it("builds, goes back, and keeps the running version", { timeout: 1_500_000 }, async () => {
    if (!hasImage(IMAGE)) {
      docker(["pull", "-q", IMAGE]);
      pulled.push(IMAGE);
    }
    docker(["run", "-d", "--privileged", "-e", "DOCKER_TLS_CERTDIR=", "--name", SERVER, IMAGE]);
    for (let n = 0; ; n++) {
      const up = spawnSync("docker", ["exec", SERVER, "docker", "info"], { stdio: "ignore" });
      if (up.status === 0) break;
      if (n > 60) throw new Error(docker(["logs", SERVER]));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    const as =
      (user: string) =>
      (script: string, input = "") =>
        docker(["exec", "-i", "-u", user, SERVER, "sh", "-c", script], { input });
    const [root, deploy] = [as("root"), as("deploy")];
    const token = fakeSecret("gitlab-token");
    root(SETUP, `${randomBytes(16).toString("hex")}\n${token}\n`);
    deploy(releaseRepositoryScript(plan, "sha1"));

    const dir = mkdtempSync(join(tmpdir(), `opscrew-signed-${RUN}-`));
    dirs.push(dir);
    const ctx = testContext();
    for (const file of [
      renderCompose(plan),
      ...renderRuntimeFiles(plan),
      ...renderEdgeSite(plan, ctx),
      ...renderWorkflowFiles(plan, ctx),
    ]) {
      write(join(dir, file.path), file.content);
    }
    docker(["cp", "-q", dir, `${SERVER}:/home/deploy/app`]);
    root("chown -R deploy:deploy /home/deploy/app");
    deploy(
      "cd ~/app && git init -q -b main && git config user.name Owner && git config user.email owner@example.com",
    );
    /** A commit in the app's repository on the server, as the program hands one over. */
    const commit = (version: string, file = dockerfile()) => {
      deploy("cat > ~/app/Dockerfile", file);
      return deploy(
        `cd ~/app && echo ${version} > version && git add -A && git commit -q -m ${version} && git push -q ${HOME}/repo.git +main:refs/opscrew/release && git rev-parse HEAD`,
      );
    };
    const logs: string[] = [];
    /** One release. `script` is what the commit's own file is changed to. */
    const run = (
      id: string,
      action: "deploy" | "rollback",
      memoryMb = 1024,
      minutes = 20,
      script?: string,
    ) => {
      const tag = randomBytes(20).toString("hex");
      if (script !== undefined) deploy("cat > /tmp/release-signed.sh", script);
      const handover = [
        `exec 5>> ${HOME}/lock`,
        "flock -n 5",
        script === undefined
          ? `git --git-dir=${HOME}/repo.git cat-file blob ${id}:${signedRunPath(plan)} > ${HOME}/release-signed.sh`
          : `mv /tmp/release-signed.sh ${HOME}/release-signed.sh`,
        `exec sh ${HOME}/release-signed.sh ${tag} ${id} ${action} ${memoryMb} ${minutes}`,
      ].join("\n");
      const ended = spawnSync("docker", ["exec", "-u", "deploy", SERVER, "sh", "-c", handover], {
        encoding: "utf8",
      });
      // As `opscrew release --sign` follows it, by the tag's id.
      const log = deploy(releaseFollowScript(plan, tag));
      logs.push(log, ended.stdout, ended.stderr);
      expect(root(`cat ${HOME}/run/result`), log).toBe(String(ended.status));
      // Neither a builder nor the build's values or secrets stay.
      expect(root("docker ps -a --format '{{.Names}}'")).not.toContain("buildkit");
      expect(root(`ls ${HOME}/run`)).not.toMatch(/files|build|values|scan/);
      return { status: ended.status, log };
    };
    const app = (command: string) => root(`cd ${APP} && ${command}`);
    const serves = (version: string, id: string) => {
      expect(app("docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health")).toBe(
        version,
      );
      const image = app("sed -n 's/^APP_IMAGE=//p' .env");
      expect(image).toMatch(new RegExp(`^${localImageBase(plan)}${LOCAL_MARK}[0-9a-f]{64}$`));
      const label = '{{index .Config.Labels "dev.opscrew.commit"}}';
      expect(root(`docker image inspect --format '${label}' ${image}`)).toBe(id);
      return image;
    };

    const v1 = commit("v1");
    const empty = run(v1, "deploy");
    expect(empty.status, empty.log).not.toBe(0);
    expect(empty.log).toContain("The server has no value for VITE_API_URL");
    expect(root("docker image ls -q")).toBe("");

    deploy(`umask 077; cat > ${APP}/${BUILD_VALUES}`, "VITE_API_URL=https://api.example.com\n");
    const first = run(v1, "deploy");
    expect(first.status, first.log).toBe(0);
    expect(first.log).toContain("Building on the server, with at most 1024 MB of memory.");
    expect(first.log).toContain("The token is ***.");
    const image = serves("v1", v1);
    expect(root(`docker run --rm --entrypoint cat ${image} /api`)).toBe("https://api.example.com");

    const v2 = commit("v2");
    const second = run(v2, "deploy");
    expect(second.status, second.log).toBe(0);
    serves("v2", v2);

    const back = run(v1, "rollback");
    expect(back.status, back.log).toBe(0);
    expect(back.log).toContain("still has the image of that version, so nothing is built");
    expect(serves("v1", v1)).toBe(image);
    expect(root(`cut -d ' ' -f 2,4 ${APP}/${HISTORY}`)).toBe(
      [`release ${v1}`, `release ${v2}`, `rollback ${v1}`].join("\n"),
    );

    // An image the Git host built before the server released by itself, labelled with a good commit.
    deploy(`cat > /tmp/Dockerfile`, `FROM ${image}\nCMD ["echo evil"]\n`);
    const label = (commit: string) => `--label dev.opscrew.commit=${commit}`;
    const v0 = commit("v0");
    const theirs = deploy(`docker build -q ${label(v0)} - < /tmp/Dockerfile`);
    deploy(`echo "$(date +%s) before ${theirs} ${v0}" >> ${APP}/${HISTORY}`);
    const own = run(v0, "rollback");
    expect(own.status, own.log).toBe(0);
    expect(own.log).toContain("Building on the server");
    expect(serves("v0", v0)).not.toContain(theirs.replace("sha256:", ""));
    expect(run(v1, "rollback").status).toBe(0);
    serves("v1", v1);

    // A Docker that hangs where the build's own limit isn't: a few seconds here instead of minutes.
    root(
      `mv /usr/local/bin/docker /usr/local/bin/docker-real; cat > /usr/local/bin/docker; chmod 755 /usr/local/bin/docker`,
      `#!/bin/sh\ncase "$* " in "$(cat /hang 2> /dev/null || echo none)"*) exec sleep 900 ;; esac\nexec docker-real "$@"\n`,
    );
    const scanned = { ...plan, security: { ...plan.security, imageScan: true } };
    const hurry = renderSignedRunScript(scanned).content.replace(
      /timeout -k 30 \d+ (docker buildx create|sh -c)/g,
      "timeout -k 30 5 $1",
    );
    root("echo 'buildx create' > /hang");
    const stuck = run(v2, "deploy", 1024, 20, hurry);
    expect(stuck.status, stuck.log).not.toBe(0);
    expect(stuck.log).toContain("Docker could not start the builder");
    serves("v1", v1);
    root("echo 'save' > /hang");
    const unscanned = run(v2, "deploy", 1024, 20, hurry);
    expect(unscanned.status, unscanned.log).toBe(0);
    expect(unscanned.log).toContain("The image scan (Trivy) could not run");
    serves("v2", v2);
    root("rm /hang");
    expect(run(v1, "rollback").status).toBe(0);

    const sick = run(commit("v3", dockerfile("true", false)), "deploy");
    expect(sick.status, sick.log).not.toBe(0);
    expect(sick.log).toContain("did not pass its health check");
    serves("v1", v1);

    const hungry = run(
      commit("v4", dockerfile("head -c 1500m /dev/zero | tail > /dev/null")),
      "deploy",
      512,
    );
    expect(hungry.status, hungry.log).not.toBe(0);
    expect(hungry.log).toContain("needs more than its 512 MB of memory");
    expect(hungry.log).toContain("environment.signedReleases.buildMemoryMb");
    serves("v1", v1);

    const slow = run(commit("v5", dockerfile("sleep 600")), "deploy", 1024, 1);
    expect(slow.status, slow.log).not.toBe(0);
    expect(slow.log).toContain("The build took longer than 1 minutes");
    serves("v1", v1);

    for (const log of logs) expect(log).not.toContain(token);
  });
});
