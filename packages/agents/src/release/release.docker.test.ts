/**
 * `opscrew release` as a whole (feature 123, T12303 and T12304), from a real repository over real SSH to
 * a server of its own: a Docker in a container with sshd, a deploy user, the app's folder and the deploy
 * secrets in their store, and no registry. Once with Docker's classic image store and once with
 * containerd's, which name an image by different ids.
 * - a first release, built on the server within its limit, with a secret build value from the store
 *   that is in no layer, history or log, and a scan;
 * - a second one, built by this computer's Docker and sent over, with this computer's secret;
 * - a build that needs more memory than its limit: only the build ends;
 * - a Dockerfile that is a link out of the commit, and another app on the server: both refused;
 * - a run that is killed in its build, as by a restart: its builder, secrets and files go;
 * - the same commit released twice, which leaves the version from before it on the server;
 * - a connection cut while the image is sent: nothing of it stays, and the next try works;
 * - a connection cut in the middle of a release: it goes on alone, and the same command follows it to
 *   its end; one that fails without anybody watching is reported as failed;
 * - a rollback to the version before, by its image alone;
 * - a changed secret, which the running version is started with under the change's own approval.
 *
 * Runs only on Linux with OPSCREW_DOCKER_TESTS=1. It removes its containers with their volumes, and
 * the images it pulled.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, rm, symlink, writeFile } from "node:fs/promises";
import { NodeStreamRunner, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { buildRepository, IMAGES, LOCAL_MARK, localImageBase } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { rollback } from "../rollback";
import { ensureDeployKey } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { keepStoreVersion } from "../shared/secret-dates";
import { releasedPlan, releaseProject, type ScriptedApprovalHandler, testPlan } from "../testing";
import { checkValueChange } from "../values";
import { writeAppValues } from "../values/record";
import { changeReleasedValues } from "../values/released";
import { type ReleaseOptions, releaseApp } from "./run";

const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
if (!RUN) console.warn("[agents] skipping the releases over SSH: OPSCREW_DOCKER_TESTS=1, on Linux");

const ID = randomBytes(3).toString("hex");
const SERVERS = [
  ["28", IMAGES.dockerDind.ref],
  ["29", "docker:29-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c"],
] as const;
const nameOf = (version: string) => `opscrew-ssh-release-${version}-${ID}`;
const pulled: string[] = [];
const made: (() => Promise<void>)[] = [];

function docker(args: readonly string[], input = ""): string {
  const result = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`docker ${args.slice(0, 4).join(" ")}: ${result.stderr || result.error}`);
  }
  return result.stdout.trim();
}
const hasImage = (ref: string) =>
  spawnSync("docker", ["image", "inspect", ref], { stdio: "ignore" }).status === 0;

const plan: DeployPlan = (() => {
  const base = releasedPlan(testPlan({ postgres: false, userSecret: false }));
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [
        { name: "SESSION_SECRET", secret: true, source: "generated" },
        { name: "MAIL_KEY", secret: true, source: "user" },
        { name: "VITE_API_URL", secret: false, source: "user" },
        { name: "NPM_TOKEN", secret: true, buildSecret: true, source: "user" },
      ],
    },
  });
})();
/** The id of the set of deploy secrets that is there at first. */
const STORE_VERSION = "abcdefgh12345678";
const APP = `/srv/apps/${plan.app.name}`;

/** What `opscrew provision` leaves on a server, and an sshd for the deploy user. */
const SETUP = `set -eu
apk add -q --no-cache dash git curl flock util-linux-misc coreutils procps openssh-server
ln -sf "$(command -v dash)" /bin/sh
adduser -D -s /bin/sh deploy
addgroup deploy docker
sed -i 's/^deploy:!/deploy:*/' /etc/shadow
mkdir -p -m 700 /home/deploy/.ssh ${APP} /srv/edge/sites
IFS= read -r key
echo "$key" > /home/deploy/.ssh/authorized_keys
chmod 600 /home/deploy/.ssh/authorized_keys
store=${APP}/.deploy-secrets
mkdir -m 700 "$store-1"
IFS= read -r session
IFS= read -r mail
IFS= read -r token
printf 'MAIL_KEY=%s\\nSESSION_SECRET=%s\\n' "$mail" "$session" > "$store-1/OPSCREW_APP_ENV"
printf 'NPM_TOKEN=%s\\n' "$token" > "$store-1/OPSCREW_BUILD_SECRETS"
printf 'id=%s\\nnames=OPSCREW_APP_ENV OPSCREW_BUILD_SECRETS\\n' ${STORE_VERSION} > "$store-1/version"
chmod 600 "$store-1"/*
ln -s .deploy-secrets-1 "$store"
: > "$store.lock"
chown -Rh deploy:deploy /srv/apps /srv/edge /home/deploy
ssh-keygen -q -A
printf 'PasswordAuthentication no\\nSetEnv PATH=%s\\n' "$PATH" > /etc/ssh/sshd_config
/usr/sbin/sshd
`;

/** The app: it answers with its version, after `wait` seconds, and shows what its build got. */
function dockerfile(o: { healthy?: boolean; wait?: number; build?: string } = {}): string {
  const start = [
    "#!/bin/sh",
    `sleep ${o.wait ?? 0}`,
    "mkdir -p /www/api",
    ...(o.healthy === false ? [] : ["cp /version /www/api/health"]),
    'exec httpd -f -p "${PORT:-3000}" -h /www',
  ].join("\n");
  return [
    `FROM ${IMAGES.busybox.ref}`,
    "ARG VITE_API_URL",
    // A build that prints its secret.
    'RUN --mount=type=secret,id=NPM_TOKEN echo "The token is $(cat /run/secrets/NPM_TOKEN)."',
    'RUN --mount=type=secret,id=NPM_TOKEN sha256sum < /run/secrets/NPM_TOKEN > /token && echo "$VITE_API_URL" > /api',
    // Something to send that doesn't compress.
    "RUN dd if=/dev/urandom of=/blob bs=1M count=24",
    ...(o.build === undefined ? [] : [`RUN ${o.build}`]),
    "COPY version /version",
    `RUN echo ${Buffer.from(`${start}\n`).toString("base64")} | base64 -d > /start.sh && chmod 755 /start.sh`,
    'ENTRYPOINT ["/bin/sh", "-c"]',
    'CMD ["exec /start.sh"]',
    "",
  ].join("\n");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterAll(async () => {
  for (const [version] of SERVERS) {
    spawnSync("docker", ["rm", "-f", "-v", nameOf(version)], { stdio: "ignore" });
  }
  for (const ref of pulled) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
  for (const remove of made) await remove();
}, 120_000);

describe.skipIf(!RUN)("opscrew release over SSH (123)", () => {
  it.each(SERVERS)(
    "builds in both places, and survives cut connections (Docker %s)",
    { timeout: 2_400_000 },
    async (version, image) => {
      const server = nameOf(version);
      if (!hasImage(image)) {
        docker(["pull", "-q", image]);
        pulled.push(image);
      }
      docker(["run", "-d", "--privileged", "-e", "DOCKER_TLS_CERTDIR=", "--name", server, image]);
      const root = (script: string, input = "") =>
        docker(["exec", "-i", server, "sh", "-c", script], input);
      for (let n = 0; ; n++) {
        const up = spawnSync("docker", ["exec", server, "docker", "info"], { stdio: "ignore" });
        if (up.status === 0) break;
        if (n > 60) throw new Error(docker(["logs", server]));
        await sleep(1_000);
      }

      const address = docker([
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        server,
      ]);
      const tokens = { server: fakeSecret("gitlab-token"), computer: fakeSecret("github-token") };
      const w = await releaseProject(plan, {
        address,
        files: {
          Dockerfile: dockerfile(),
          version: "v1\n",
          // The server's Git would write the script with Windows' line ends.
          ".gitattributes": "*.sh text eol=crlf\n",
        },
        env: {
          DOCKER_CONFIG: process.env.DOCKER_CONFIG,
          VITE_API_URL: "https://api.example.com",
          NPM_TOKEN: tokens.computer,
        },
      });
      made.push(w.remove);
      const { deps, folder } = w;
      const key = await ensureDeployKey(deps.paths, deps.redactor);
      const session = randomBytes(16).toString("hex");
      const mail = {
        old: fakeSecret("generic-password"),
        new: fakeSecret("generic-password", "b"),
      };
      root(SETUP, `${key.publicKeyOpenSsh.trim()}\n${session}\n${mail.old}\n${tokens.server}\n`);
      const hostKey = root("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub");
      await writeFile(deps.paths.files.knownHosts, `${address} ${hostKey}\n`);

      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      const said = () => deps.reporter.text();
      const release = (options: ReleaseOptions = {}) => releaseApp(deps, options);
      const failure = async (promise: Promise<unknown>): Promise<OpsCrewError> => {
        const error = await promise.then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        if (!(error instanceof OpsCrewError))
          throw error ?? new Error(`It went through:\n${said()}`);
        return error;
      };
      const app = (command: string) => root(`cd ${APP} && ${command}`);
      const serves = (name: string, commit: string) => {
        expect(app("docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health")).toBe(
          name,
        );
        const running = app("sed -n 's/^APP_IMAGE=//p' .env");
        expect(running).toMatch(new RegExp(`^${localImageBase(plan)}${LOCAL_MARK}[0-9a-f]{64}$`));
        const format = '{{index .Config.Labels "dev.opscrew.commit"}}';
        expect(root(`docker image inspect --format '${format}' ${running}`)).toBe(commit);
        return running;
      };
      /** Nothing of a build, its secrets or its image's other names stays on the server. */
      const clean = () => {
        expect(root("docker ps -a --format '{{.Names}}'")).not.toContain("buildkit");
        expect(root("docker volume ls -q")).not.toContain("buildkit");
        expect(root("docker image ls --format '{{.Repository}}'")).not.toContain("opscrew-build");
        expect(app("ls .opscrew-release/run").split("\n").sort()).toEqual(
          expect.arrayContaining(["commit", "id", "log"]),
        );
        expect(app("ls .opscrew-release/run")).not.toMatch(/files|build|values|scan/);
        for (const token of Object.values(tokens)) {
          expect(app(`grep -rl ${token} .opscrew-release || true`)).toBe("");
        }
      };
      const noSecretIn = (ref: string) => {
        for (const token of Object.values(tokens)) {
          expect(root(`docker history --no-trunc ${ref}`)).not.toContain(token);
          expect(root(`docker image inspect ${ref}`)).not.toContain(token);
          expect(root(`docker save ${ref} | grep -ac ${token} || true`)).toBe("0");
          expect(said()).not.toContain(token);
        }
      };
      const tokenIn = (ref: string) => root(`docker run --rm --entrypoint cat ${ref} /token`);
      const sum = (token: string) => root("sha256sum", token);
      /** Every session of the deploy user ends, as when a network goes. */
      const cut = () => root("pkill -KILL -f 'sshd(-session)?: deploy' || true");
      const until = async (done: () => boolean) => {
        for (let n = 0; !done(); n++) {
          if (n > 600) throw new Error(`It took too long:\n${said()}`);
          await sleep(200);
        }
      };

      // 1. Built on the server.
      const first = await release({ build: { place: "server", memoryMb: 1024 } });
      expect(first, said()).toEqual({
        changed: true,
        commit: w.first,
        summary: expect.stringContaining("was released"),
      });
      const v1 = serves("v1", w.first);
      expect(requests[0]?.details).toContain("nothing yet");
      expect(tokenIn(v1)).toBe(sum(tokens.server));
      expect(root(`docker run --rm --entrypoint cat ${v1} /api`)).toBe("https://api.example.com");
      noSecretIn(v1);
      expect(said()).toMatch(/Trivy|CRITICAL|vulnerabilit/i);
      expect(said()).toContain("The token is ***.");
      clean();
      // The app's own settings don't reach its build, nor the build's the app.
      expect(app("docker compose exec -T app env")).not.toContain("NPM_TOKEN");

      // 2. Built here, with this computer's secret, and sent over.
      const second = await folder.commit("Version 2", { version: "v2\n" });
      await release({ build: { place: "computer" } });
      const v2 = serves("v2", second);
      expect(requests[1]?.details).toMatch(
        /Commits that come with this release \(1\):\n.*Version 2/,
      );
      expect(tokenIn(v2)).toBe(sum(tokens.computer));
      noSecretIn(v2);
      clean();
      expect(docker(["image", "ls", "-q", buildRepository(plan)])).toBe("");

      // 3. A build over its limit ends alone. From here on without the scan, which takes long.
      await writeArtifact("plan", deps.paths.files.plan, {
        ...plan,
        security: { ...plan.security, imageScan: false },
      });
      await folder.commit("Too much", {
        Dockerfile: dockerfile({ build: "head -c 1500m /dev/zero | tail > /dev/null" }),
        version: "v3\n",
      });
      const hungry = await failure(release({ build: { place: "server", memoryMb: 512 } }));
      expect(hungry.message, said()).toContain("needs more than its 512 MB of memory");
      expect(hungry.message).toContain("--build-memory");
      expect(hungry.message).toContain(`The server runs ${second.slice(0, 12)}.`);
      serves("v2", second);
      clean();
      // One that fails for another reason isn't taken for it.
      await folder.commit("Broken", { Dockerfile: dockerfile({ build: "exit 3" }) });
      const broken = await failure(release({ build: { place: "server", memoryMb: 512 } }));
      expect(broken.message, said()).toContain("The image could not be built.");
      clean();

      // A Dockerfile that leads out of the commit would show the build another file of the server.
      await rm(`${folder.root}/Dockerfile`);
      await symlink("/etc/passwd", `${folder.root}/Dockerfile`);
      await folder.commit("A link");
      const link = await failure(release({ build: { place: "server", memoryMb: 1024 } }));
      expect(link.message, said()).toContain("is a link out of the commit");
      clean();
      await rm(`${folder.root}/Dockerfile`);

      // Another app that came to the server since the plan was made.
      root("mkdir /srv/apps/blog && : > /srv/apps/blog/.env");
      expect((await failure(release({ commit: second }))).message).toContain('also runs "blog"');
      root("rm /srv/apps/blog/.env && rmdir /srv/apps/blog");

      // A run that ends in its build without a word, as by a restart.
      await folder.commit("Slow", { Dockerfile: dockerfile({ build: "echo waiting; sleep 300" }) });
      const killed = failure(release({ build: { place: "server", memoryMb: 1024 } }));
      await until(() => /^.*#\d+ [\d.]+ waiting$/m.test(said()));
      expect(root("docker ps --format '{{.Names}}'")).toContain("buildkit");
      root(`pkill -KILL -s "$(pgrep -o -f '^sh ${APP}/[.]opscrew-release/run/release$')"`);
      expect((await killed).message, said()).toContain("was cut off on the server");
      serves("v2", second);
      clean();

      // 4. The connection goes while the image is sent.
      const third = await folder.commit("Version 3", { Dockerfile: dockerfile() });
      const before = root("docker image ls -aq --no-trunc");
      const real = new NodeStreamRunner();
      const half = {
        open: (command: string, args: readonly string[]) => {
          const ssh = real.open(command, args);
          const write = ssh.stream._write.bind(ssh.stream);
          let sent = 0;
          ssh.stream._write = (chunk: Buffer, encoding, callback) => {
            sent += chunk.length;
            if (sent > 4 * 1024 * 1024 && sent - chunk.length <= 4 * 1024 * 1024) cut();
            write(chunk, encoding, callback);
          };
          return ssh;
        },
      };
      const lost = await failure(
        releaseApp({ ...deps, streams: half }, { build: { place: "computer" } }),
      );
      expect(lost.message, said()).toContain("did not arrive on the server in full");
      expect(root("docker image ls -aq --no-trunc")).toBe(before);
      serves("v2", second);
      await release({ build: { place: "computer" } });
      serves("v3", third);
      expect(said()).toContain("The image was not scanned");
      // The same commit again: version 2 stays there to go back to.
      await release({ build: { place: "server", memoryMb: 1024 } });
      expect(serves("v3", third)).not.toBe(v2);
      root(`docker image inspect ${v2}`);
      clean();

      // 5. The connection goes in the middle of a release, which ends well without it.
      const fourth = await folder.commit("Version 4", {
        Dockerfile: dockerfile({ wait: 12 }),
        version: "v4\n",
      });
      const asked = requests.length;
      const marks = said().split("Starting the new version.").length;
      const watched = failure(release({ build: { place: "server", memoryMb: 1024 } }));
      await until(() => said().split("Starting the new version.").length > marks);
      cut();
      const gone = await watched;
      expect(gone.message).toContain("The connection to the server was lost");
      expect(app("ls .opscrew-release/run")).not.toContain("result");
      const followed = await release();
      expect(followed, said()).toMatchObject({ changed: true, commit: fourth });
      // Followed, not started again.
      expect(requests).toHaveLength(asked + 1);
      serves("v4", fourth);
      clean();

      // 6. And one that fails with nobody watching, whatever its log claims.
      await appendFile(`${folder.root}/version`, "broken\n");
      const fifth = await folder.commit("Version 5", {
        Dockerfile: dockerfile({ healthy: false }),
      });
      const again = said().split("Starting the new version.").length;
      const unseen = failure(release({ build: { place: "server", memoryMb: 1024 } }));
      await until(() => said().split("Starting the new version.").length > again);
      cut();
      expect((await unseen).message).toContain("The connection to the server was lost");
      await until(() => app("ls .opscrew-release/run").includes("result"));
      const failed = await failure(release());
      expect(failed.message).toContain(`The release of ${fifth.slice(0, 12)} failed.`);
      expect(failed.message).toContain(`The server runs ${fourth.slice(0, 12)}.`);
      expect(failed.message).toContain("did not pass its health check");
      const v4 = serves("v4", fourth);
      expect(requests).toHaveLength(asked + 2);
      // Shown once: the next one is a new release, which goes back to version 3 by its commit.
      const back = await release({ commit: third, build: { place: "server", memoryMb: 1024 } });
      expect(back.changed).toBe(true);
      expect(requests.at(-1)?.details).toMatch(/GO AWAY with this release \(1\):\n.*Version 4/);
      const now = serves("v3", third);
      // Version 5 never started, so version 4 is still the one before.
      const idOf = (ref: string) => `sha256:${ref.split(LOCAL_MARK)[1]}`;
      expect(app("head -n 2 .opscrew-release/released").split("\n")).toEqual([now, v4].map(idOf));
      expect(root(`docker image inspect --format there ${v4}`)).toBe("there");

      const trail = deps.audit.entries.map(({ action }) => action);
      expect(trail.filter((action) => action === "release finished")).toHaveLength(6);
      expect(trail.filter((action) => action === "release failed")).toHaveLength(4);
      expect(trail.filter((action) => action === "release cut off")).toHaveLength(1);

      // 7. Back to version 4, by the image that is still there: nothing is built or fetched.
      const images = root("docker image ls -aq --no-trunc");
      const rolled = await rollback(deps, {});
      expect(rolled, said()).toMatchObject({ kind: "rolled-back", target: { commit: fourth } });
      expect(serves("v4", fourth)).toBe(v4);
      expect(root("docker image ls -aq --no-trunc")).toBe(images);
      expect(requests.at(-1)?.details).toContain("nothing is built");
      clean();

      // 8. A new value: one approval, and the same version runs with it.
      const mailKey = () => app("docker compose exec -T app env | sed -n 's/^MAIL_KEY=//p'");
      expect(mailKey()).toBe(mail.old);
      await writeAppValues(deps, plan, {
        app: { MAIL_KEY: mail.old, SESSION_SECRET: session },
        build: { NPM_TOKEN: tokens.server, VITE_API_URL: "https://api.example.com" },
      });
      await writeFile(
        generatedValuesFile(deps),
        JSON.stringify({ env: { SESSION_SECRET: session } }),
      );
      // The move left no deploy secret at the Git host, which nothing here asks.
      await writeFile(
        deps.paths.files.deploySecrets,
        JSON.stringify({ repo: "acme/shop", names: [] }),
      );
      await keepStoreVersion(deps.paths, {
        version: STORE_VERSION,
        updatedAt: new Date().toISOString(),
      });
      const before8 = requests.length;
      const current = await readArtifact("plan", deps.paths.files.plan);
      const checked = await checkValueChange(deps, current, {
        set: ["MAIL_KEY"],
        unset: [],
        redeploy: true,
      });
      await changeReleasedValues(deps, current, checked, { MAIL_KEY: mail.new });
      expect(requests).toHaveLength(before8 + 1);
      expect(mailKey(), said()).toBe(mail.new);
      expect(app("docker compose exec -T app env")).toContain(session);
      expect(serves("v4", fourth)).toBe(v4);
      clean();

      for (const token of [...Object.values(tokens), ...Object.values(mail), session]) {
        expect(JSON.stringify(deps.audit.entries)).not.toContain(token);
        expect(said()).not.toContain(token);
      }
    },
  );
});
