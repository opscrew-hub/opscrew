/**
 * The two game agents in containers, for the tests of typed config-edit (feature 089, T8912, T8921
 * and T8922): the rendered Docker agent in `IMAGES.nodeAlpine`, and the native one on Debian with
 * its data helper and sudoers file, each with a test's own files and grants. The game's folder and
 * the files in it belong to the user that plays the game, with modes 0755 and 0644.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  linuxGsmHomeDir,
  linuxGsmSudoersPath,
  linuxGsmUser,
  nativeAgentFiles,
} from "@opscrew/connector-ssh-host";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { expect } from "vitest";
import { docker, hasImage } from "../../__fixtures__/docker";
import { noWebProcessPlan, testPlan } from "../../__fixtures__/plans";
import { IMAGES } from "../../pins";
import { renderGameAgentBounds, renderGameAgentFiles } from "../game-agent";
import { renderNativeGameAgentScript } from "../native-game-agent-script";

/** Why these tests don't run here, or `undefined` when they do. */
export function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  return undefined;
}

/**
 * Debian 12's slim image, by the digest of its multi-arch index (read from Docker Hub with
 * `docker buildx imagetools inspect debian:bookworm-slim`, 2026-12-18).
 */
const DEBIAN =
  "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";

/** The run's id, in every container's name. */
const RUN = randomBytes(3).toString("hex");
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
/** Every container this test starts gets these limits. */
const LIMITS = ["--cpus", "2", "--memory", "1g"];

/** A Docker plan whose agent has these typed grants. */
function dockerPlan(grants: readonly object[]): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      agent: {
        enabled: true,
        dataDir: "data",
        allowedActions: ["status", "config-edit"],
        writableConfigs: grants,
      },
    },
  });
}

/** A native LinuxGSM plan of the app `test`, whose agent has these typed grants. */
function nativePlan(grants: readonly object[]): DeployPlan {
  const base = noWebProcessPlan({ provider: "own" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: "test" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: {
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "config-edit"],
        writableConfigs: grants,
      },
    },
  });
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The rendered bounds manifest of `plan`. */
function boundsOf(plan: DeployPlan): string {
  const content = renderGameAgentBounds(plan)?.content;
  if (content === undefined) throw new Error("The plan renders no bounds.");
  expect(JSON.parse(content)).toMatchObject({ schemaVersion: 2 });
  return content;
}

/** `script` as a module: the part before `marker` (its start), then `exports`. */
function moduleOf(script: string, marker: string, exports: string): string {
  const start = script.indexOf(marker);
  expect(start).toBeGreaterThan(0);
  return `${script.slice(0, start)}export { ${exports} };\n`;
}

/** Runs `script` with `sh` in `container` as `user` and returns its output, trimmed. */
export function sh(container: string, user: string, script: string): string {
  return docker(["exec", "-u", user, container, "sh", "-c", script], { timeoutMs: 600_000 });
}

/** A file's bytes in `container`, read as root. */
export function bytesOf(container: string, file: string): string {
  return Buffer.from(sh(container, "0", `base64 -w 0 ${file}`), "base64").toString("utf8");
}

/** `uid:gid:mode` of a path in `container`. */
export function ownerOf(container: string, file: string): string {
  return sh(container, "0", `stat -c '%u:%g:%a' ${file}`);
}

/** The names in a folder of `container`, dotfiles included, sorted. */
export function namesIn(container: string, folder: string): string[] {
  return sh(container, "0", `ls -A ${folder}`).split("\n").filter(Boolean).sort();
}

/**
 * The runner in a container (`docker exec -i`): one request per line in, one JSON line per
 * request out. Everything it printed stays in `stdout` and `stderr`.
 */
export class Runner {
  stdout = "";
  stderr = "";
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private waiting: ((line: string) => void) | undefined;
  private readonly exited: Promise<number | null>;

  constructor(args: string[]) {
    this.child = spawn("docker", args, { env: DOCKER_ENV });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.stdout += `${line}\n`;
      const waiting = this.waiting;
      this.waiting = undefined;
      if (waiting) waiting(line);
      else this.lines.push(line);
    });
    this.exited = new Promise((resolve) => this.child.on("close", resolve));
  }

  /** The runner's next line, parsed. */
  next(): Promise<Record<string, unknown>> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(JSON.parse(queued));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`The runner answered nothing in 60 s:\n${this.stderr}`)),
        60_000,
      );
      this.waiting = (line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      };
    });
  }

  /** Sends one request and returns the reply. */
  ask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.child.stdin.write(`${JSON.stringify(request)}\n`);
    return this.next();
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await this.exited;
  }
}

/** What differs between the two runtimes for the shared steps. */
export interface Runtime {
  container: string;
  /** The game's data folder, as the agent's container sees it. */
  folder: string;
  /** The native game user's home folder, where the `root: home` grant's file is. */
  home?: string;
  recovery: string;
  audit: string;
  /** `uid:gid` of the user that writes the file. */
  owner: string;
  /** Another user's `uid:gid`, given the file for the last patch. */
  other: string;
  /** Credentials this runtime's agent holds, besides the fixture's: never in any output. */
  secrets: string[];
  runner: () => Runner;
}

/** The game's files, by path in its data folder, and what the plan grants of them. */
export interface GameFiles {
  readonly grants: readonly object[];
  readonly files: Readonly<Record<string, string>>;
  /** Folders of {@link files} the native game user's home folder has too. */
  readonly homeFolders?: readonly string[];
}

/** Writes `files` below `folder`, making their folders. */
function writeFiles(folder: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(`${folder}/${path}`), { recursive: true });
    writeFileSync(`${folder}/${path}`, text);
  }
}

/** Containers and folders to remove, and images this test pulled. */
const containers: string[] = [];
const folders: string[] = [];
const pulled: string[] = [];

function pull(ref: string): void {
  if (hasImage(ref)) return;
  docker(["pull", "-q", ref]);
  pulled.push(ref);
}

/** A temp folder for one runtime, forward slashes for Docker's bind mounts. */
function tempFolder(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `opscrew-t8912-${name}-`)).replaceAll("\\", "/");
  folders.push(dir);
  return dir;
}

/** Removes the containers, temp folders and images of this file's runtimes. */
export function cleanUp(): void {
  for (const name of containers) {
    spawnSync("docker", ["rm", "-f", "-v", name], { env: DOCKER_ENV, stdio: "ignore" });
  }
  for (const dir of folders) {
    // The containers left files of their own users there, which only root can remove on Linux.
    spawnSync(
      "docker",
      [
        ...["run", "--rm", "-v", `${dir}:/clean`, IMAGES.nodeAlpine.ref],
        ...["find", "/clean", "-mindepth", "1", "-delete"],
      ],
      { env: DOCKER_ENV, stdio: "ignore" },
    );
    rmSync(dir, { recursive: true, force: true });
  }
  for (const ref of pulled) {
    spawnSync("docker", ["image", "rm", ref], { env: DOCKER_ENV, stdio: "ignore" });
  }
}

/** The Docker agent's container `name`, with the game's files at `/game-data`. */
export function dockerRuntime(name: string, { grants, files }: GameFiles): Runtime {
  pull(IMAGES.nodeAlpine.ref);
  const plan = dockerPlan(grants);
  const bounds = boundsOf(plan);
  const script = renderGameAgentFiles(plan).find((file) =>
    file.path.endsWith("/game-agent.mjs"),
  )?.content;
  if (script === undefined) throw new Error("The plan renders no game-agent.mjs.");
  const dir = tempFolder("docker");
  for (const folder of ["game-data", "game-config-recovery", "log", "opt"]) {
    mkdirSync(`${dir}/${folder}`);
  }
  writeFiles(`${dir}/game-data`, files);
  writeFileSync(`${dir}/bounds.json`, bounds);
  writeFileSync(
    `${dir}/opt/agent.mjs`,
    moduleOf(script, "main().catch(", "handleAction, loadBounds, CONFIG_CAPABILITY"),
  );
  writeFileSync(
    `${dir}/opt/runner.mjs`,
    readFileSync(new URL("./game-config-runner.mjs", import.meta.url)),
  );
  const container = `opscrew-t8912-docker-${name}-${RUN}`;
  containers.push(container);
  docker([
    "run",
    "-d",
    "--name",
    container,
    ...LIMITS,
    "--user",
    "1000:1000",
    "--read-only",
    "-e",
    "OPSCREW_GAME_BOUNDS_FILE=/etc/opscrew/game-agent.bounds.json",
    "-e",
    `OPSCREW_GAME_BOUNDS_SHA256=${sha256(bounds)}`,
    "-e",
    "OPSCREW_GAME_AUDIT_LOG=/var/log/opscrew/game-agent.audit.jsonl",
    "-v",
    `${dir}/game-data:/game-data`,
    "-v",
    `${dir}/game-config-recovery:/game-config-recovery`,
    "-v",
    `${dir}/log:/var/log/opscrew`,
    "-v",
    `${dir}/bounds.json:/etc/opscrew/game-agent.bounds.json:ro`,
    "-v",
    `${dir}/opt:/opt/t8912:ro`,
    IMAGES.nodeAlpine.ref,
    "tail",
    "-f",
    "/dev/null",
  ]);
  // As the deploy creates them: the deploy user's data, and its recovery folder with mode 0700.
  sh(
    container,
    "0",
    [
      "chown -R 1000:1000 /game-data /game-config-recovery /var/log/opscrew",
      "find /game-data /var/log/opscrew -type d -exec chmod 0755 {} +",
      "find /game-data -type f -exec chmod 0644 {} +",
      "chmod 0700 /game-config-recovery",
    ].join(" && "),
  );
  expect(sh(container, "1000", "id -u; touch /probe 2>/dev/null || echo read-only")).toBe(
    "1000\nread-only",
  );
  return {
    container,
    folder: "/game-data",
    recovery: "/game-config-recovery",
    audit: "/var/log/opscrew/game-agent.audit.jsonl",
    owner: "1000:1000",
    other: "1001:1001",
    secrets: [],
    runner: () =>
      new Runner([
        "exec",
        "-i",
        container,
        "node",
        "/opt/t8912/runner.mjs",
        "docker",
        "/opt/t8912/agent.mjs",
      ]),
  };
}

/** The native agent's container `name`, with the game's files in its `serverfiles`. */
export function nativeRuntime(name: string, game: GameFiles): Runtime {
  pull(DEBIAN);
  const app = "test";
  const user = linuxGsmUser(app);
  const home = linuxGsmHomeDir(app);
  const plan = nativePlan(game.grants);
  const bounds = boundsOf(plan);
  const digest = sha256(bounds);
  const script = renderNativeGameAgentScript(plan);
  const runtime = `/run/opscrew-game-agent-${app}`;
  const helper = `/usr/local/libexec/opscrew-linuxgsm-data-${app}`;
  const serverScript = plan.gameServer?.linuxgsm?.serverScript;
  if (serverScript === undefined) throw new Error("The native plan has no LinuxGSM server script.");
  // The data helper and the sudoers file exactly as the native `game-agent` step writes them.
  const real = nativeAgentFiles(app, serverScript, { script, boundsJson: bounds });
  if (real.dataHelper === undefined) throw new Error("The bounds grant no data helper.");
  const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
  const dir = tempFolder("native");
  const homes = game.homeFolders ?? [];
  const parts: Record<string, string | Buffer> = {
    "agent.mjs": script,
    "bounds.json": bounds,
    "agent-module.mjs": moduleOf(
      script,
      "// Start the approved service or one of its fixed helpers.",
      "createAgent, read, audit, execute",
    ),
    "runner.mjs": readFileSync(new URL("./game-config-runner.mjs", import.meta.url)),
    "data-helper": real.dataHelper,
    sudoers: real.sudoers,
    credentials: `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\n`,
    // No systemd in a container: a stand-in that says the game runs and logs who asked.
    systemctl: `#!/bin/sh\necho "$(id -u) $*" >> /tmp/systemctl.calls\ncase "$1" in is-active) echo active ;; show) echo 1 ;; *) exit 1 ;; esac\n`,
  };
  for (const [file, content] of Object.entries(parts)) writeFileSync(`${dir}/${file}`, content);
  writeFiles(`${dir}/files`, game.files);
  const container = `opscrew-t8912-native-${name}-${RUN}`;
  containers.push(container);
  docker([
    "run",
    "-d",
    "--name",
    container,
    ...LIMITS,
    "-v",
    `${dir}:/t:ro`,
    DEBIAN,
    "tail",
    "-f",
    "/dev/null",
  ]);
  const agentDir = `/etc/opscrew/game-agent/${app}`;
  sh(
    container,
    "0",
    `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends nodejs sudo >/dev/null 2>&1
useradd -m -s /bin/sh deploy
mkdir -p /srv/gamesrv
useradd --system --create-home --home-dir ${home} --shell /bin/bash ${user}
chmod 0750 ${home}
cp -R /t/files ${home}/serverfiles
${homes.map((folder) => `cp -R /t/files/${folder} ${home}/${folder}`).join("\n")}
for one in ${["serverfiles", ...homes].join(" ")}; do
  chown -R ${user}:${user} ${home}/$one
  find ${home}/$one -type d -exec chmod 0755 {} +
  find ${home}/$one -type f -exec chmod 0644 {} +
done
install -d -m 0755 -o root -g root /etc/opscrew /etc/opscrew/game-agent ${agentDir} /usr/local/libexec /opt/t8912
install -m 0644 -o root -g root /t/agent.mjs ${agentDir}/agent.mjs
install -m 0644 -o root -g root /t/bounds.json ${agentDir}/bounds.json
# Stands in for the agent unit's read-only bind of ${agentDir} at ${runtime}.
ln -s ${agentDir} ${runtime}
install -m 0755 -o root -g root /t/data-helper ${helper}
install -m 0440 -o root -g root /t/sudoers ${linuxGsmSudoersPath(app)}
visudo -cf ${linuxGsmSudoersPath(app)} >/dev/null
install -m 0755 -o root -g root /t/systemctl /usr/bin/systemctl
install -m 0644 -o root -g root /t/agent-module.mjs /t/runner.mjs /opt/t8912/
# The agent unit's credentials and action log live in the app's folder (ProtectHome=true).
install -d -m 0755 -o root -g root /srv/apps
install -d -m 0750 -o deploy -g deploy /srv/apps/${app}
install -m 0600 -o deploy -g deploy /t/credentials /srv/apps/${app}/game-agent.env`,
  );
  const ids = (login: string) =>
    sh(container, "0", `echo "$(id -u ${login}):$(id -g ${login})"`);
  return {
    container,
    folder: `${home}/serverfiles`,
    home,
    recovery: `${home}/.opscrew-config-recovery`,
    audit: `/srv/apps/${app}/game-agent.audit.jsonl`,
    owner: ids(user),
    other: ids("deploy"),
    secrets: [token],
    runner: () =>
      new Runner([
        "exec",
        "-i",
        "-u",
        "deploy",
        "-e",
        `OPSCREW_GAME_APP=${app}`,
        "-e",
        `OPSCREW_GAME_USER=${user}`,
        "-e",
        `OPSCREW_GAME_BOUNDS_FILE=${runtime}/bounds.json`,
        "-e",
        `OPSCREW_GAME_BOUNDS_SHA256=${digest}`,
        "-e",
        `OPSCREW_GAME_CREDENTIALS_FILE=/srv/apps/${app}/game-agent.env`,
        "-e",
        `OPSCREW_GAME_AUDIT_LOG=/srv/apps/${app}/game-agent.audit.jsonl`,
        container,
        "node",
        "/opt/t8912/runner.mjs",
        "native",
        "/opt/t8912/agent-module.mjs",
      ]),
  };
}
