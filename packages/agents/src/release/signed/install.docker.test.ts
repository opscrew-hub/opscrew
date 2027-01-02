/**
 * Signed releases as a whole (feature 123, T12309 to T12311), on a server of its own: Ubuntu with a real
 * systemd, Docker and sshd, which OpsCrew reaches as the login `deploy`, and a Git host beside it that
 * serves one repository over SSH to the keys it was given, for reading.
 * - no installation while the server has a runner, a key that a Git host had or one of nobody's, or a clock
 *   that differs from this computer's;
 * - an installation that is cut off after each of its commands releases nothing, and goes on when it is
 *   run again;
 * - the timer alone releases a signed tag to a running new version, and is there after a restart;
 * - a key is replaced while the Git host is off: what the old one signs is refused, the new one releases;
 * - turned off, nothing of it is left on either side, and `opscrew release` works;
 * - turned on again, it is another deployment from number 0, where no tag of before counts;
 * - `opscrew release --sign` and `opscrew rollback --sign` sign what that server takes, and follow it.
 *
 * Runs only on Linux with OPSCREW_DOCKER_TESTS=1. It removes its containers with their volumes, its
 * network and its image.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHostPlan, readSignedReleases } from "@opscrew/connector-ssh-host";
import type { GitPlatformClient, GitPlatformDeployKey, RemoteExec } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import {
  IMAGES,
  releaseTagMessage,
  releaseTagName,
  SIGNED_RELEASE_PROGRAM,
  signedReleaseDir,
  signedReleaseState,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rollback } from "../../rollback";
import { ensureDeployKey } from "../../shared";
import {
  releasedPlan,
  releaseProject,
  type ScriptedApprovalHandler,
  testPlan,
} from "../../testing";
import { releaseApp } from "../run";
import { checkSignedReleases } from "./check";
import { changeSigningKeys } from "./keys";
import { releaseSigned } from "./release";
import { ensureSignedReleases, readKeyTitle, type SignedReleasesServices } from "./setup";

const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
if (!RUN) console.warn("[agents] skipping signed releases: OPSCREW_DOCKER_TESTS=1, on Linux");

const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";
const NAME = `opscrew-signed-install-${randomBytes(3).toString("hex")}`;
const [SERVER, GIT] = [`${NAME}-server`, `${NAME}-git`];
const DOCKERFILE = `FROM ${UBUNTU}
RUN apt-get update -qq \\
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus procps \\
      openssh-server git curl ca-certificates iptables docker.io docker-buildx docker-compose-v2 \\
 && rm -rf /var/lib/apt/lists/* \\
 && systemctl mask getty.target console-getty.service systemd-logind.service \\
 && useradd -m -s /bin/sh -G docker deploy && useradd -m -s /bin/sh git \\
 && mkdir -p /run/sshd
STOPSIGNAL SIGRTMIN+3
VOLUME /var/lib/docker /var/lib/containerd
CMD ["/sbin/init"]
`;
const APP = "shop";
const HOME = `/srv/apps/${APP}`;
const [DIR, STATE] = [signedReleaseDir(APP), signedReleaseState(APP)];
const TIMER = `opscrew-signed-release@${APP}.timer`;
const real = new NodeCommandRunner();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function docker(args: readonly string[], input = "") {
  const done = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    timeout: 900_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  return { status: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
}
function must(args: readonly string[], input = ""): string {
  const { status, stdout, stderr } = docker(args, input);
  if (status !== 0) throw new Error(`docker ${args.slice(0, 5).join(" ")}: ${stderr}${stdout}`);
  return stdout.trim();
}
const on =
  (container: string) =>
  (script: string, input = "") =>
    must(["exec", "-i", container, "sh", "-c", script], input);
const [server, git] = [on(SERVER), on(GIT)];

/** An app that answers its health check with its version. */
const APP_DOCKERFILE = `FROM ${IMAGES.busybox.ref}
COPY version /version
RUN mkdir -p /www/api && cp /version /www/api/health
ENTRYPOINT ["/bin/sh", "-c"]
CMD ["exec httpd -f -p \\"\${PORT:-3000}\\" -h /www"]
`;

/** What `opscrew provision` leaves on a server, as far as a release needs it. */
const SETUP = `set -eu
mkdir -p -m 700 /home/deploy/.ssh ${HOME} /srv/edge/sites
IFS= read -r key
echo "$key" > /home/deploy/.ssh/authorized_keys
store=${HOME}/.deploy-secrets
mkdir -m 700 "$store-1"
IFS= read -r session
printf 'SESSION_SECRET=%s\\n' "$session" > "$store-1/OPSCREW_APP_ENV"
printf 'id=%s\\nnames=OPSCREW_APP_ENV\\n' abcdefgh12345678 > "$store-1/version"
chmod 600 "$store-1"/* /home/deploy/.ssh/authorized_keys
ln -s .deploy-secrets-1 "$store"
: > "$store.lock"
chown -Rh deploy:deploy /srv/apps /srv/edge /home/deploy
`;

const basePlan = (() => {
  const base = releasedPlan(testPlan({ postgres: false, userSecret: false }));
  return DeployPlanSchema.parse({
    ...base,
    security: { ...base.security, imageScan: false },
    app: { ...base.app, env: [{ name: "SESSION_SECRET", secret: true, source: "generated" }] },
  });
})();

const signedBy = (keys: readonly { name: string; publicKey: string }[]): DeployPlan =>
  DeployPlanSchema.parse({
    ...basePlan,
    environment: { ...basePlan.environment, signedReleases: { keys, buildMemoryMb: 1024 } },
  });

/** The Git host's API, whose deploy keys are lines in its server's `authorized_keys`. */
class GitHost {
  keys: GitPlatformDeployKey[] = [];
  calls = 0;
  #ids = 0;
  constructor(
    private readonly sshUrl: string,
    private readonly pusher: string,
  ) {
    this.#write();
  }
  readonly client = {
    getRepo: async () => {
      this.calls++;
      return { defaultBranch: "main", private: true, sshUrl: this.sshUrl };
    },
    deployKeys: async () => {
      this.calls++;
      return this.keys;
    },
    addReadKey: async (_remote: unknown, input: { title: string; publicKey: string }) => {
      const key = { id: ++this.#ids, title: input.title, key: input.publicKey, readOnly: true };
      this.keys.push(key);
      this.#write();
      return key;
    },
    removeDeployKey: async (_remote: unknown, id: number) => {
      this.keys = this.keys.filter((key) => key.id !== id);
      this.#write();
    },
  } as unknown as GitPlatformClient;

  #write() {
    // A read key can only fetch.
    const read = `restrict,command="case \\"$SSH_ORIGINAL_COMMAND\\" in git-upload-pack*) exec git shell -c \\"$SSH_ORIGINAL_COMMAND\\";; esac; echo read-only >&2; exit 1" `;
    const lines = [this.pusher, ...this.keys.map(({ key }) => `${read}${key}`)];
    git(
      "umask 077; mkdir -p ~git/.ssh && cat > ~git/.ssh/authorized_keys && chown -R git:git ~git/.ssh",
      `${lines.join("\n")}\n`,
    );
  }
}
const gitHostUp = () => git("/usr/sbin/sshd");
const gitHostDown = () => git("pkill -x sshd || true");

const subnet = `10.${100 + ((randomBytes(1)[0] ?? 0) % 100)}.${randomBytes(1)[0]}`;
const [SERVER_IP, GIT_IP] = [`${subnet}.10`, `${subnet}.11`];

let w: Awaited<ReturnType<typeof setUp>>;
/** The first period's deployment. */
let firstId = "";

async function booted() {
  for (let n = 0; ; n++) {
    const { stdout } = docker(["exec", SERVER, "systemctl", "is-system-running"]);
    const up = docker(["exec", SERVER, "docker", "info"]).status === 0;
    if (up && ["running", "degraded"].includes(stdout.trim())) return;
    if (n > 90) throw new Error(`The server didn't start: ${stdout}${must(["logs", SERVER])}`);
    await sleep(1_000);
  }
}

async function setUp() {
  must(["build", "-q", "-t", NAME, "-"], DOCKERFILE);
  must(["network", "create", "--subnet", `${subnet}.0/24`, NAME]);
  must([
    ...["run", "-d", "--name", SERVER, "--privileged", "--cgroupns=private"],
    ...["--tmpfs", "/run", "--tmpfs", "/run/lock", "--network", NAME, "--ip", SERVER_IP, NAME],
  ]);
  must(["run", "-d", "--name", GIT, "--network", NAME, "--ip", GIT_IP, NAME, "sleep", "infinity"]);
  git("mkdir -p /run/sshd && ssh-keygen -q -A");
  await booted();

  const keys = await mkdtemp(join(tmpdir(), "opscrew-signed-install-"));
  const keyFile = (name: string) => join(keys, name);
  const makeKey = async (name: string) => {
    const args = ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", keyFile(name)];
    expect((await real.run("ssh-keygen", args)).stderr).toBe("");
    const line = (await readFile(keyFile(`${name}.pub`), "utf8")).trim();
    return { name, publicKey: line.split(" ").slice(0, 2).join(" ") };
  };
  const laptop = await makeKey("laptop");
  const token = await makeKey("token");
  const pusher = await makeKey("pusher");
  const plan = signedBy([laptop]);
  const project = await releaseProject(plan, {
    address: SERVER_IP,
    files: { Dockerfile: APP_DOCKERFILE, version: "v1\n" },
  });
  const { folder } = project;
  const sshUrl = `ssh://git@${GIT_IP}/srv/git/shop.git`;
  const host = new GitHost(sshUrl, pusher.publicKey);
  git(
    "git init -q --bare -b main /srv/git/shop.git && git --git-dir=/srv/git/shop.git config uploadpack.allowFilter true && chown -R git:git /srv/git",
  );
  gitHostUp();

  // Pushes go to the Git host beside the server; the project's origin stays the plan's.
  const ssh = `ssh -F none -i ${keyFile("pusher")} -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null`;
  const push = async (...refs: string[]) => {
    const args = ["-c", `core.sshCommand=${ssh}`, "push", "-q", "--force", sshUrl, ...refs];
    await folder.git(args);
  };
  const signWith = async (name: string) => {
    await folder.git(["config", "gpg.format", "ssh"]);
    await folder.git(["config", "user.signingkey", keyFile(`${name}.pub`)]);
  };
  await signWith("laptop");

  const deps = { ...project.deps, terminal: real, clock: { now: () => new Date() } };
  const key = await ensureDeployKey(deps.paths, deps.redactor);
  server(SETUP, `${key.publicKeyOpenSsh.trim()}\n${randomBytes(16).toString("hex")}\n`);
  const hostKey = server("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub");
  await writeFile(deps.paths.files.knownHosts, `${SERVER_IP} ${hostKey}\n`);
  // Root through Docker, and the look itself, with what the server says when one of them fails.
  const remote: RemoteExec = {
    run: async (command, options) => {
      const args = ["exec", "-i", "-u", "deploy", SERVER, "sh", "-c", command];
      const { status, stdout, stderr } = docker(args, options?.input);
      if (status !== 0) console.warn(`${command.slice(0, 200)} ended with ${status}: ${stderr}`);
      return { exitCode: status, stdout, stderr };
    },
  } as RemoteExec;
  await readSignedReleases(remote, APP, { rootImage: IMAGES.caddy.ref });
  const services: SignedReleasesServices = { gitPlatform: host.client };
  const remove = async () => {
    await project.remove();
    await rm(keys, { recursive: true, force: true });
  };
  return {
    ...project,
    ...{ remove, deps, plan, host, services, token, push, signWith, keyFile, ssh, sshUrl },
  };
}
const readPlan = () => readArtifact("plan", w.deps.paths.files.plan);
const savePlan = (plan: DeployPlan) => writeArtifact("plan", w.deps.paths.files.plan, plan);
const said = () => w.deps.reporter.text();
const install = async (services = w.services, clock = w.deps.clock) => {
  const outcome = await ensureSignedReleases({ ...w.deps, clock }, await readPlan(), {
    services,
    phase: "provision",
    command: "opscrew provision",
    host: "ask",
    record: savePlan,
  });
  await savePlan(outcome.plan);
  return outcome;
};
const deploymentId = async () => (await readPlan()).deployment.signedReleases?.id ?? "";

/** Signs the release `number` of `commit` with the key Git signs with, and pushes it with its commit. */
async function sign(number: number, commit: string, deployment?: string) {
  const name = releaseTagName(basePlan, number);
  const message = releaseTagMessage({
    deployment: deployment ?? (await deploymentId()),
    number,
    action: "deploy",
    expires: new Date(Date.now() + 3_600_000),
  });
  await w.folder.git(["tag", "-s", "-m", message, name, commit]);
  await w.push(`${commit}:refs/heads/main`, `refs/tags/${name}`);
}
/** Waits until the record FILE has a line that says TEXT. */
async function recorded(file: "releases" | "refusals" | "looked", text: RegExp) {
  for (let n = 0; ; n++) {
    const lines = docker(["exec", SERVER, "cat", `${STATE}/${file}`]).stdout;
    const line = lines.split("\n").find((one) => text.test(one));
    if (line !== undefined) return line;
    if (n > 200) {
      const log = docker(["exec", SERVER, "sh", "-c", `cat ${STATE}/* ${HOME}/*/run/log`]);
      throw new Error(`${file} never said ${text}:\n${log.stdout}`);
    }
    await sleep(3_000);
  }
}
const serves = (version: string) =>
  expect(
    server(`cd ${HOME} && docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health`),
  ).toBe(version);
const commitOf = (version: string) => w.folder.commit(version, { version: `${version}\n` });

describe.skipIf(!RUN)("signed releases on a server with systemd (123)", () => {
  beforeAll(async () => {
    w = await setUp();
  }, 900_000);
  afterAll(async () => {
    spawnSync("docker", ["rm", "-f", "-v", SERVER, GIT], { stdio: "ignore" });
    spawnSync("docker", ["network", "rm", NAME], { stdio: "ignore" });
    spawnSync("docker", ["image", "rm", NAME], { stdio: "ignore" });
    await w?.remove();
  }, 120_000);

  it("isn't installed while a way around the signatures is there", async () => {
    const { requests } = w.deps.approvalHandler as ScriptedApprovalHandler;
    const refused = async (says: RegExp, clock = w.deps.clock) => {
      await expect(install(w.services, clock), said()).rejects.toThrow(says);
      expect(requests).toEqual([]);
      expect(server(`ls -d ${DIR} ${STATE} ${SIGNED_RELEASE_PROGRAM} 2>/dev/null || true`)).toBe(
        "",
      );
      expect(w.host.keys).toEqual([]);
    };
    // A runner by its service, which doesn't even run, by its program and by its folder.
    const unit = "/etc/systemd/system/actions.runner.acme-shop.box.service";
    server(`printf '[Service]\\nExecStart=/bin/true\\n' > ${unit} && systemctl daemon-reload`);
    await refused(/has a runner.*actions\.runner\.acme-shop\.box/);
    server(`rm ${unit} && systemctl daemon-reload`);
    server("cp /bin/sleep /usr/local/bin/act_runner && (setsid act_runner 600 > /dev/null 2>&1 &)");
    await refused(/has a runner.*act_runner/);
    server("pkill act_runner; rm /usr/local/bin/act_runner");
    server("mkdir -p /srv/runners/shop");
    await refused(/has a runner.*\/srv\/runners\/shop/);
    server("rmdir /srv/runners/shop");
    // A key of nobody's.
    const stranger = (await readFile(w.keyFile("pusher.pub"), "utf8")).trim();
    const keys = "/home/deploy/.ssh/authorized_keys";
    server(`cp -p ${keys} ${keys}.was && cat >> ${keys}`, `${stranger}\n`);
    await refused(/login deploy.*didn't put there/s);
    server(`mv ${keys}.was ${keys}`);
    // And a clock that differs; the container has the machine's own, so this computer's is moved.
    const ahead = { now: () => new Date(Date.now() + 600_000) };
    await refused(/clock is 10 minutes behind/, ahead);
  }, 300_000);

  it("releases nothing when it is cut off after any command, and goes on from there", async () => {
    // bash, whose DEBUG trap ends the step before its command number CUT + 1.
    server(
      "cat > /tmp/cut.sh",
      `set -T; n=0; trap 'n=$((n + 1)); [ "$n" -le "$CUT" ] || { trap - DEBUG; exit 99; }' DEBUG\n`,
    );
    let cut = 1;
    let wasCut = false;
    /** The server as root reaches it, where the step's own script is cut off. */
    const remote = {
      run: async (command: string, options: { input?: string } = {}) => {
        const applies = command.includes("signed-releases.apply");
        if (applies) expect(command).toMatch(/^sh -c '/);
        const { status, stdout, stderr } = docker(
          [
            ...[
              "exec",
              "-i",
              "-e",
              `CUT=${cut}`,
              ...(applies ? ["-e", "BASH_ENV=/tmp/cut.sh"] : []),
            ],
            ...[SERVER, "sh", "-c", applies ? command.replace(/^sh/, "bash") : command],
          ],
          options.input,
        );
        if (applies) wasCut = status !== 0;
        return { exitCode: status, stdout, stderr };
      },
    } as unknown as RemoteExec;
    const services: SignedReleasesServices = {
      ...w.services,
      host: {
        inspect: async () => {
          throw new Error("The signed releases need no inspection.");
        },
        apply: async (_remote, plan, options) => {
          const params: Record<string, unknown> = plan.steps[0]?.params ?? {};
          for (; ; cut += 3) {
            const applied = await applyHostPlan(remote, plan, options).catch(() => undefined);
            if (applied !== undefined) return applied;
            expect(wasCut, `${cut}`).toBe(true);
            // Without the number it releases nothing, and with it all that it goes by is in place.
            const number = docker(["exec", SERVER, "cat", `${DIR}/number`]);
            if (number.status !== 0) {
              const program = docker(["exec", SERVER, "sh", SIGNED_RELEASE_PROGRAM, APP]);
              expect(program.status, `${cut}`).not.toBe(0);
            } else {
              const text = (file: string) => must(["exec", SERVER, "cat", file]);
              for (const [file, name] of [
                [SIGNED_RELEASE_PROGRAM, "program"],
                [`${DIR}/allowed_signers`, "allowedSigners"],
                [`${DIR}/known_hosts`, "knownHosts"],
                [`${DIR}/settings`, "settings"],
              ] as const) {
                expect(text(file), `${cut}: ${name}`).toBe(String(params[name]).trim());
              }
            }
            const releases = docker(["exec", SERVER, "cat", `${STATE}/releases`]);
            expect(releases.status, `${cut}`).not.toBe(0);
          }
        },
      },
    };
    await install(services);
    expect(cut).toBeGreaterThan(30);
    firstId = await deploymentId();
    expect(firstId).toMatch(/^[a-z2-7]{26}$/);
    expect(w.host.keys.map(({ title }) => title)).toEqual([readKeyTitle(w.plan)]);
    expect(said()).toContain("The server read the repository: Nothing new to release.");
    // The next provision has nothing left to do.
    expect((await install()).approval).toBeUndefined();
    expect(await deploymentId()).toBe(firstId);
  }, 1_800_000);

  it("keeps what it needs to itself, and its timer after a restart", async () => {
    const stat = (...paths: string[]) => server(`stat -c '%U %a' ${paths.join(" ")} | sort -u`);
    const files = ["allowed_signers", "known_hosts", "number", "read_key", "settings"];
    expect(stat(...files.map((name) => `${DIR}/${name}`))).toBe("root 600");
    expect(stat(DIR)).toBe("root 700");
    expect(stat(STATE, SIGNED_RELEASE_PROGRAM)).toBe("root 755");
    const asDeploy = docker(["exec", "-u", "deploy", SERVER, "cat", `${DIR}/read_key`]);
    expect(asDeploy.stderr).toContain("Permission denied");
    // The key reads the repository and nothing else.
    const readKey = `GIT_SSH_COMMAND='ssh -F none -i ${DIR}/read_key -o UserKnownHostsFile=${DIR}/known_hosts'`;
    const url = `ssh://git@${GIT_IP}/srv/git/shop.git`;
    server(`${readKey} git ls-remote ${url}`);
    server(
      "rm -rf /tmp/r && git init -q /tmp/r && cd /tmp/r && git config user.name x && git config user.email x@example.com && git commit -q --allow-empty -m x",
    );
    const write = docker([
      ...["exec", SERVER, "sh", "-c"],
      `cd /tmp/r && ${readKey} git push ${url} HEAD:refs/heads/x`,
    ]);
    expect(write.status).not.toBe(0);
    expect(write.stderr).toContain("read-only");
    // No private key left this server or that computer.
    expect(JSON.stringify(w.deps.audit) + said()).not.toContain("PRIVATE KEY");

    must(["restart", "-t", "30", SERVER]);
    await booted();
    expect(server(`systemctl is-active ${TIMER}`)).toBe("active");
    const now = server("date -u +%Y-%m-%dT%H:%M:%SZ");
    for (let n = 0; (server(`cat ${STATE}/looked`).split(" ")[0] ?? "") <= now; n++) {
      if (n > 60) throw new Error("The timer didn't start the program after the restart.");
      await sleep(3_000);
    }
  }, 600_000);

  it("releases a signed tag to a running new version, by its timer alone", async () => {
    const v1 = await w.folder.git(["rev-parse", "HEAD"]);
    await sign(1, v1);
    expect(await recorded("releases", / 1 (released|failed) /)).toMatch(
      new RegExp(` 1 released deploy ${v1} laptop -$`),
    );
    serves("v1");
    expect(server(`cat ${DIR}/number`)).toBe("1");
  }, 1_200_000);

  it("replaces a key while the Git host is off: the old one releases nothing more", async () => {
    const id = await deploymentId();
    gitHostDown();
    const calls = w.host.calls;
    const result = await changeSigningKeys(w.deps, {
      remove: "laptop",
      add: { name: "token", file: w.keyFile("token.pub") },
      services: w.services,
    });
    expect(result.changed, said()).toBe(true);
    expect(w.host.calls).toBe(calls);
    expect(server(`cat ${DIR}/allowed_signers`)).toMatch(/^token .*$/);
    expect(server(`cat ${DIR}/number`)).toBe("1");
    expect(await deploymentId()).toBe(id);
    gitHostUp();

    const v2 = await commitOf("v2");
    await sign(2, v2);
    expect(await recorded("refusals", / 2 /)).toContain("not in the approved plan");
    serves("v1");
    await w.signWith("token");
    await sign(3, v2);
    expect(await recorded("releases", / 3 (released|failed) /)).toMatch(
      new RegExp(` 3 released deploy ${v2} token -$`),
    );
    serves("v2");
  }, 1_200_000);

  it("leaves nothing behind when it is turned off, and `opscrew release` works", async () => {
    await changeSigningKeys(w.deps, { off: true, services: w.services });
    expect(
      server(
        `ls -d ${DIR} ${STATE} ${SIGNED_RELEASE_PROGRAM} /etc/systemd/system/*opscrew-signed* /etc/systemd/system/*/*opscrew-signed* ${HOME}/.opscrew-release/build-values ${HOME}/.opscrew-release/release-signed.sh 2>/dev/null || true`,
      ),
    ).toBe("");
    expect(server("systemctl list-units --all --no-legend 'opscrew-signed*'")).toBe("");
    expect(w.host.keys).toEqual([]);
    expect(git("wc -l < ~git/.ssh/authorized_keys")).toBe("1");
    expect((await readPlan()).environment).toEqual(basePlan.environment);
    serves("v2");

    const v3 = await commitOf("v3");
    const released = await releaseApp(w.deps, { build: { place: "server", memoryMb: 1024 } });
    expect(released, said()).toMatchObject({ changed: true, commit: v3 });
    serves("v3");
  }, 1_200_000);

  it("is another deployment when it is turned on again: no tag of before counts", async () => {
    await savePlan({ ...(await readPlan()), environment: signedBy([w.token]).environment });
    await install();
    expect(server(`cat ${DIR}/number`)).toBe("0");
    expect(await deploymentId()).not.toBe(firstId);
    // The tags 2 and 3 are still in the repository, and the key that signed 3 may release now.
    expect(await recorded("refusals", / 3 /)).toContain("is for another deployment");
    serves("v3");
    const v4 = await commitOf("v4");
    await sign(4, v4);
    await recorded("releases", / 4 released /);
    serves("v4");
    // And the same again changes nothing.
    expect((await install()).approval).toBeUndefined();
  }, 1_200_000);

  it("takes what the commands sign, a release and a rollback, and they follow it", async () => {
    await w.folder.git(["remote", "set-url", "--push", "origin", w.sshUrl]);
    await w.folder.git(["config", "core.sshCommand", w.ssh]);
    const v4 = await w.folder.git(["rev-parse", "HEAD"]);
    const v5 = await commitOf("v5");
    const released = await releaseSigned(w.deps);
    expect(released, said()).toMatchObject({ number: 5, commit: v5, waiting: false });
    serves("v5");
    expect(said()).toContain("The server: Release 5 is under way.");

    const back = await rollback(w.deps, { sign: true });
    expect(back, said()).toMatchObject({
      status: "deployed",
      target: { commit: v4 },
      signedRelease: 6,
    });
    serves("v4");
    expect(await recorded("releases", / 6 released /)).toContain(` rollback ${v4} token `);
    expect(said()).toContain("The server still has the image of that version");
    expect(await checkSignedReleases(w.deps, await readPlan())).toEqual({
      changed: [],
      ways: [],
      left: false,
    });
  }, 1_200_000);
});
