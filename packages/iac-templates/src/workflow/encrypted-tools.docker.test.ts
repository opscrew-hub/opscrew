// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in the test's programs and values.
/**
 * Deploys on real Docker from a file of each tool (feature 127, T12704, SC-12701, SC-12703). The
 * real SOPS, dotenvx, git-crypt, git-secret and age encrypt the files; the scripts are the ones in
 * the rendered pipelines, with `/srv` in a temporary folder:
 * - GitLab's whole deploy, rollback and `after_script` on the server's own runner, with a registry,
 *   Compose and OpsCrew's edge: a missing and a wrong key, a file that is cut off, plain or changed,
 *   a deploy, a deploy with a new key, a rollback to the earlier one, a deploy that fails in the
 *   middle and one that is cancelled there;
 * - the step of GitHub, Forgejo and Gitea that decrypts, for a deploy and a rollback.
 *
 * After each, no value may be in a log, a step's output, an image, a container that is left, or any
 * file but the app's own environment and what a rollback of it needs.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1, and only on x86-64: git-crypt publishes no other binary.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ENCRYPTION_TOOLS,
  type EncryptionTool,
  generateAgeIdentity,
  isSharedKeyTool,
  sharedKeyFor,
} from "@opscrew/core";
import { CICD_HOSTS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { EDGE_PROJECT } from "../edge";
import { IMAGES, LOCAL_TOOLS, TOOL_RELEASES, TOOLS } from "../pins";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { withBuild } from "./__fixtures__/plans";
import { fakeBin, skipReason } from "./__fixtures__/sh";
import { ENCRYPTED_ENV_NAMES_FILE } from "./encrypted-env";
import { renderWorkflowFiles } from "./index";

const reason =
  skipReason() ?? (process.arch === "x64" ? undefined : "git-crypt has a binary only for x86-64");
if (reason) console.warn(`[iac-templates] skipping the deploys from encrypted files: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `enctools${RUN}`;
const TEST_EDGE_PROJECT = `opscrew-enctools-edge-${RUN}`;
const TOOLS_IMAGE = `opscrew-enctools-${RUN}:test`;
const REGISTRY_IMAGE =
  "registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586";
const REGISTRY = `opscrew-enctools-registry-${RUN}`;
const FILE = ".env.production";
const DATABASE = `DATABASE_URL=postgres://app:${RUN}@db:5432/app`;
const HOSTS = ["github-actions", "forgejo-actions", "gitea-actions"] as const;

/** The binaries of the tools that encrypt, each checked against its SHA-256. */
const DOWNLOADS = {
  "dotenvx.tgz": {
    url: "https://github.com/dotenvx/dotenvx/releases/download/v2.38.2/dotenvx-2.38.2-linux-amd64.tar.gz",
    sha256: "37d8e26600b707e4ec450b1ab57571159f6ac39be736b04886a0fcc66527a1bb",
  },
  "git-crypt": {
    url: "https://github.com/AGWA/git-crypt/releases/download/0.8.0/git-crypt-0.8.0-linux-x86_64",
    sha256: "522683f89693ad2da1f3fa7e1076f5e8934619a55ff2e1246866eeb2ad587b0c",
  },
  "age.tgz": {
    url: `https://github.com/${TOOL_RELEASES.age.repo}/releases/download/v${TOOLS.age.version}/age-v${TOOLS.age.version}-linux-amd64.tar.gz`,
    sha256: TOOLS.age.sha256.amd64,
  },
  sops: LOCAL_TOOLS.sops.assets["linux-amd64"],
};

/** Everything of this test but the tools' own folder, which has the plain files. */
let work = "";
/** The tools' folder: plain files and the private keys of those who encrypt. */
let sealing = "";
let imageBase = "";
let madeEdgeNetwork = false;
let untaggedBefore = "";
const pulled: string[] = [];

const srv = (...path: string[]) => join(work, "srv", ...path);
const appFolder = () => srv("apps", APP);
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The app's own variables, and the parts of them no log may have. */
interface Values {
  env: Record<string, string>;
  secrets: string[];
  dotenv: string;
}

function newValues(): Values {
  const [token, note, pem] = [0, 1, 2].map(() => randomBytes(16).toString("hex")) as [
    string,
    string,
    string,
  ];
  const text = `${note} # $HOME "all" \\n 100%`;
  const key = `-----BEGIN TEST-----\n${pem}\n-----END TEST-----`;
  return {
    env: { API_TOKEN: token, NOTE: text, SIGNING_KEY: key },
    secrets: [token, note, pem],
    dotenv: `API_TOKEN=${token}\nNOTE='${text}'\nSIGNING_KEY="${key.replaceAll("\n", "\\n")}"\n`,
  };
}

/** One commit's encrypted file, and how its key gets to the runner. */
interface Sealed {
  content: Buffer;
  values: Values;
}

/** One tool: its file's path, how it encrypts, and the runner's keys for it. */
interface Sealer {
  path: string;
  /** Encrypts `values`; a shared key is a new one each time, and a runner's own stays. */
  seal: (values: Values) => Promise<Sealed>;
  /** Puts the key of every file sealed so far on the runner. */
  giveKeys: () => void;
  /** Puts a key there that opens none of them. */
  giveWrongKey: () => void;
}

/** Runs the tools on `folder` in their image, as this user and without a network. */
function tools(folder: string, script: string): string {
  const user = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
  return docker(
    ["run", "--rm", "-i", "--network", "none", "--user", user, "-e", "HOME=/tmp"].concat([
      "-v",
      `${folder}:/work`,
      "-w",
      "/work",
      TOOLS_IMAGE,
      "bash",
      "-euo",
      "pipefail",
      "-s",
    ]),
    { input: `exec 2>&1\n${script}\n` },
  );
}

/** Images without a name, as an interrupted or unnamed build leaves. */
const untagged = () => docker(["images", "-q", "--no-trunc", "--filter", "dangling=true"]);

const keysFolder = () => srv("runners", APP, ".sops");

/** Empties the runner's keys; the pinned sops stays, as `opscrew provision` leaves it. */
function noKeys(): void {
  rmSync(keysFolder(), { recursive: true, force: true });
  mkdirSync(keysFolder(), { recursive: true, mode: 0o700 });
  copyFileSync(join(sealing, "sops"), join(keysFolder(), "sops"));
  chmodSync(join(keysFolder(), "sops"), 0o755);
}

function keyFile(path: string, content: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
}

const gpg = (home: string, ...args: string[]) => {
  const done = spawnSync("gpg", ["--homedir", home, "--batch", "--no-tty", ...args], {
    encoding: "buffer",
  });
  spawnSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" });
  if (done.status !== 0) throw new Error(`gpg ${args.join(" ")}: ${done.stderr}`);
  return done.stdout;
};

/** A key for GnuPG as the runner's host plan makes it, in a new home at `home`. */
function gpgKey(home: string, email: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const parameters = join(home, "key.params");
  writeFileSync(
    parameters,
    `%no-protection\nKey-Type: eddsa\nKey-Curve: ed25519\nKey-Usage: sign\nSubkey-Type: ecdh\nSubkey-Curve: cv25519\nSubkey-Usage: encrypt\nName-Real: Test\nName-Email: ${email}\nExpire-Date: 0\n%commit\n`,
  );
  gpg(home, "--quiet", "--gen-key", parameters);
  rmSync(parameters);
}

function sealer(tool: EncryptionTool): Sealer {
  const folder = mkdtempSync(join(sealing, `${tool}-`));
  const at = (...path: string[]) => join(folder, ...path);
  if (isSharedKeyTool(tool)) {
    const keys: { id: string; key: Buffer }[] = [];
    let made = 0;
    return {
      path: FILE,
      seal: async (values) => {
        const one = `v${++made}`;
        mkdirSync(at(one));
        writeFileSync(at(one, FILE), values.dotenv);
        tools(
          at(one),
          tool === "dotenvx"
            ? `dotenvx encrypt -f ${FILE} && cp .env.keys key && cp ${FILE} sealed`
            : [
                "git init -q . && git config user.name T && git config user.email t@example.com",
                `git-crypt init && git-crypt export-key key && echo '${FILE} filter=git-crypt diff=git-crypt' > .gitattributes`,
                `git add .gitattributes ${FILE} && git commit -qm values && git cat-file blob HEAD:${FILE} > sealed`,
              ].join("\n"),
        );
        const content = readFileSync(at(one, "sealed"));
        keys.push(
          await sharedKeyFor(tool, { file: FILE, content, key: readFileSync(at(one, "key")) }),
        );
        return { content, values };
      },
      giveKeys: () => {
        noKeys();
        for (const { id, key } of keys) keyFile(join(keysFolder(), "keys", tool, `${id}.key`), key);
      },
      giveWrongKey: () => {
        noKeys();
        // Made right, for another file.
        const other = sealerOfOther(tool);
        keyFile(join(keysFolder(), "keys", tool, `${other.id}.key`), other.key);
      },
    };
  }
  if (ENCRYPTION_TOOLS[tool].opensWith === "gpg") {
    const path = `${FILE}.secret`;
    const home = at("runner");
    gpgKey(home, "runner@shop.invalid");
    writeFileSync(at("runner.asc"), gpg(home, "--armor", "--export"));
    tools(
      folder,
      [
        "git init -q . && git config user.name T && git config user.email t@example.com",
        "mkdir -m 0700 mine && export GNUPGHOME=/work/mine",
        "gpg --batch --quiet --passphrase '' --quick-gen-key 'Me <me@example.com>' default default never",
        "gpg --batch --quiet --import runner.asc",
        "git secret init && git secret tell me@example.com runner@shop.invalid",
      ].join("\n"),
    );
    return {
      path,
      seal: async (values) => {
        writeFileSync(at(FILE), values.dotenv);
        tools(
          folder,
          `export GNUPGHOME=/work/mine\n[ -s .gitsecret/paths/mapping.cfg ] || git secret add ${FILE}\ngit secret hide`,
        );
        return { content: readFileSync(at(path)), values };
      },
      giveKeys: () => {
        noKeys();
        cpSync(home, join(keysFolder(), "gpg"), {
          recursive: true,
          filter: (f) => !/\/S\./.test(f),
        });
        chmodSync(join(keysFolder(), "gpg"), 0o700);
      },
      giveWrongKey: () => {
        noKeys();
        gpgKey(join(keysFolder(), "gpg"), "other@shop.invalid");
      },
    };
  }
  const runner = generateAgeIdentity(undefined, { postQuantum: false });
  const mine = generateAgeIdentity(undefined, { postQuantum: false });
  const identity = (key: string) => () => {
    noKeys();
    keyFile(join(keysFolder(), "age.key"), `${key}\n`);
  };
  return {
    path: FILE,
    seal: async (values) => {
      writeFileSync(at(FILE), values.dotenv);
      tools(
        folder,
        ENCRYPTION_TOOLS[tool].opensWith === "sops"
          ? `sops encrypt --age ${mine.recipient},${runner.recipient} --input-type dotenv --output-type dotenv ${FILE} > sealed`
          : `age -r ${mine.recipient} -r ${runner.recipient} -o sealed ${FILE}`,
      );
      return { content: readFileSync(at("sealed")), values };
    },
    giveKeys: identity(runner.identity),
    giveWrongKey: identity(generateAgeIdentity(undefined, { postQuantum: false }).identity),
  };
}

/** The key of a file of its own, for {@link Sealer.giveWrongKey}. */
const others = new Map<EncryptionTool, { id: string; key: Buffer }>();
const sealerOfOther = (tool: EncryptionTool) => {
  const other = others.get(tool);
  if (other === undefined) throw new Error(`No other key of ${tool}.`);
  return other;
};

function planFor(path: string, provider: DeployPlan["cicd"]["provider"]): DeployPlan {
  const base = withBuild(testPlan(), "railpack", { language: "node", version: "22" });
  const { registry, workflowPath } = CICD_HOSTS[provider];
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: APP, build: { ...base.app.build, probe: "wget" } },
    services: [],
    dns: { provider: "none", proxied: false },
    cicd: { ...base.cicd, provider, registry, workflowPath: workflowPath([]), branch: "main" },
    environment: { ...base.environment, runner: "server", encryptedEnvFile: path },
    deploy: { strategy: "recreate", drainSeconds: 5, snapshots: false },
  });
}

/** A repository with the files `plan` renders and, at each commit, one encrypted file. */
function repository(name: string, plan: DeployPlan, path: string) {
  const root = join(work, "repos", name);
  mkdirSync(root, { recursive: true });
  const ctx = testContext({ github: { owner: "acme", repo: APP } });
  const workflow = renderWorkflowFiles(plan, ctx);
  for (const file of [
    renderCompose(plan),
    ...renderRuntimeFiles(plan),
    ...renderEdgeSite(plan, ctx),
    ...workflow,
  ]) {
    const target = join(root, file.path);
    mkdirSync(dirname(target), { recursive: true });
    const text = file.path.endsWith("edge/compose.yaml")
      ? file.content.replace(/^ {4}ports:\n(?: {6}- .+\n)+/m, "")
      : file.content;
    // The steps that moved to files of their own, as the scripts below.
    writeFileSync(target, file.path.endsWith(".sh") ? inWork(text) : text);
  }
  const git = (...args: string[]) => {
    const done = spawnSync(
      "git",
      ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args],
      { cwd: root, encoding: "utf8" },
    );
    if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
    return done.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  const write = (content: Buffer | string) => writeFileSync(join(root, path), content);
  const commit = (content: Buffer) => {
    write(content);
    git("add", "-A", "-f");
    git("commit", "-q", "-m", "values");
    return git("rev-parse", "HEAD");
  };
  return { root, workflow: workflow[0]?.content ?? "", write, commit };
}

const inWork = (script: string) => script.replaceAll("/srv/", `${srv()}/`);

let step = 0;

interface Ran {
  status: number | null;
  /** What the job's log shows: the lines that name what to hide are the runner's, which drops them. */
  log: string;
}

/** What a job of the server's runner gets, and none of this test's own variables. */
const jobEnv = (extra: Record<string, string>) => ({
  PATH: `${join(work, "bin")}:${process.env.PATH ?? ""}`,
  HOME: join(work, "home"),
  TMPDIR: join(work, "tmp"),
  WORK: work,
  OPSCREW_APPS_DIR: srv("apps"),
  OPSCREW_EDGE_DIR: srv("edge"),
  ...extra,
});

const logs: string[] = [];

function logged(file: string, status: number | null): Ran {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const log = lines.filter((line) => !line.startsWith("::add-mask::")).join("\n");
  // The raw log is this test's; the job's is without the lines above.
  rmSync(file);
  logs.push(log);
  return { status, log };
}

/** Runs `script` as a runner's shell does, until `until` is true: then it is cancelled. */
async function run(
  script: string,
  cwd: string,
  env: Record<string, string>,
  until?: () => boolean,
): Promise<Ran> {
  const file = join(work, `step-${++step}.sh`);
  const log = join(work, `step-${step}.log`);
  writeFileSync(file, inWork(script));
  const out = openSync(log, "w");
  const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], {
    cwd,
    env: jobEnv(env),
    stdio: ["ignore", out, out],
    detached: true,
  });
  const ended = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  if (until !== undefined) {
    const deadline = Date.now() + 120_000;
    while (!until() && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(child.exitCode, readFileSync(log, "utf8")).toBeNull();
    process.kill(-(child.pid ?? 0), "SIGTERM");
  }
  const status = await ended;
  rmSync(file);
  return logged(log, status);
}

/** The folder of the app on the server and what runs of it: nothing of both may change. */
function serverState(): string {
  const files = spawnSync(
    "sh",
    [
      "-c",
      'cd "$1" 2> /dev/null && find . -type f ! -path "./.docker/*" -exec sha256sum {} + | sort',
      "sh",
      appFolder(),
    ],
    { encoding: "utf8" },
  ).stdout;
  return `${files}\n${docker(["ps", "-aq", "--no-trunc", "--filter", `label=com.docker.compose.project=${APP}`])}`;
}

/** The environment the app's container runs with. */
function appRunsWith(): Record<string, string> {
  const compose = join(appFolder(), "compose.yaml");
  const id = docker(["compose", "-f", compose, "ps", "-q", "app"]).trim();
  expect(id, "the app's container").not.toBe("");
  const env = JSON.parse(docker(["inspect", "--format", "{{json .Config.Env}}", id])) as string[];
  return Object.fromEntries(
    env.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/** Where a value may be: the app's environment, what a rollback needs of it, and Alloy's masks. */
const ALLOWED = new RegExp(
  `^srv/apps/${APP}/(?:[.\\w-]+/)?(?:app\\.env|mask\\.re)(?:\\.previous)?$`,
);

/** No value of `all` is anywhere but in the app's own environment. */
function nothingLeft(all: readonly Values[], images: readonly string[]): void {
  const secrets = all.flatMap((values) => values.secrets);
  const patterns = join(sealing, "patterns");
  writeFileSync(patterns, `${secrets.join("\n")}\n`);
  const found = spawnSync(
    "grep",
    ["-rlaF", "-f", patterns, `--exclude-dir=${sealing.split("/").at(-1)}`, tmpdir()],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).stdout.split("\n");
  const outside = found
    .filter(Boolean)
    .map((file) => (file.startsWith(`${work}/`) ? file.slice(work.length + 1) : file))
    .filter((file) => !ALLOWED.test(file));
  expect(outside).toEqual([]);
  for (const secret of secrets) for (const log of logs) expect(log.includes(secret)).toBe(false);
  // The reader's containers are gone, and no step made an image or changed the app's.
  expect(docker(["ps", "-aq", "--filter", `ancestor=${IMAGES.nodeAlpine.ref}`])).toBe("");
  expect(untagged()).toBe(untaggedBefore);
  for (const image of images) {
    const made = `${docker(["history", "--no-trunc", image])}${docker(["inspect", image])}`;
    for (const secret of secrets) expect(made.includes(secret)).toBe(false);
  }
  // No agent of GnuPG's outlives a step.
  const agents = spawnSync("pgrep", ["-f", `gpg-agent.*${work}`], { encoding: "utf8" });
  expect(agents.stdout.trim()).toBe("");
}

/** Builds and pushes an image of the app built from `commit`; without `healthy` its check fails. */
function appImage(name: string, commit: string, healthy: boolean): string {
  const tag = `${imageBase}:${name}`;
  const health = healthy ? "mkdir -p /www/api && echo ok > /www/api/health" : "mkdir -p /www";
  docker(["build", "-q", "-t", tag, "-"], {
    input: `FROM ${IMAGES.busybox.ref}\nLABEL dev.opscrew.commit="${commit}"\nRUN ${health}\nCMD ["sh", "-c", "exec httpd -f -p \${PORT:-3000} -h /www"]\n`,
  });
  docker(["push", "-q", tag]);
  const [digest = ""] = JSON.parse(
    docker(["inspect", "--format", "{{json .RepoDigests}}", tag]),
  ) as string[];
  expect(digest).toMatch(/@sha256:[0-9a-f]{64}$/);
  return digest;
}

/** `content` with one character changed inside what the tool encrypted. */
function changed(content: Buffer): Buffer {
  const text = content.toString("latin1");
  // In a file that leaves the names readable, inside the first value.
  const mark = /(?:encrypted:|data:)/.exec(text);
  const at = mark === null ? Math.floor(content.length / 2) : mark.index + mark[0].length + 6;
  const copy = Buffer.from(content);
  const now = String.fromCharCode(copy[at] ?? 0);
  copy[at] = mark === null ? (copy[at] ?? 0) ^ 1 : (now === "A" ? "B" : "A").charCodeAt(0);
  return copy;
}

describe.skipIf(Boolean(reason))("deploys from a file of each tool, on Docker (T12704)", () => {
  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "opscrew-enctools-"));
    sealing = mkdtempSync(join(tmpdir(), "opscrew-enctools-sealing-"));
    for (const folder of ["home", "tmp", "srv/apps", "srv/edge/sites"]) {
      mkdirSync(join(work, folder), { recursive: true });
    }
    const files = Object.entries(DOWNLOADS).map(
      ([file, { url, sha256 }]) =>
        `RUN curl -fsSL --retry 3 "${url}" -o /tmp/${file} && echo "${sha256}  /tmp/${file}" | sha256sum -c -`,
    );
    docker(["build", "-q", "-t", TOOLS_IMAGE, "-"], {
      input: [
        `FROM ${IMAGES.nodeDebian.ref}`,
        "RUN apt-get update -q && apt-get install -qy --no-install-recommends ca-certificates curl git git-secret gnupg gawk libssl3t64 libstdc++6",
        ...files,
        "RUN tar -xzf /tmp/dotenvx.tgz -C /usr/local/bin && tar -xzf /tmp/age.tgz -C /opt && install -m 0755 /opt/age/age /tmp/git-crypt /tmp/sops /usr/local/bin/",
        "RUN dotenvx --version && git-crypt --version && age --version && sops --version --disable-version-check && git secret --version",
        "",
      ].join("\n"),
    });
    tools(sealing, "cp /usr/local/bin/sops sops");
    for (const image of [
      IMAGES.nodeAlpine.ref,
      IMAGES.busybox.ref,
      IMAGES.kamalProxy.ref,
      IMAGES.caddy.ref,
      REGISTRY_IMAGE,
    ]) {
      if (hasImage(image)) continue;
      docker(["pull", "-q", image]);
      pulled.push(image);
    }
    docker(["run", "-d", "--name", REGISTRY, "-p", "127.0.0.1::5000", REGISTRY_IMAGE]);
    const port = docker(["port", REGISTRY, "5000/tcp"]).split(":").at(-1) ?? "";
    imageBase = `localhost:${port}/acme/${APP}`;
    for (let i = 0; i < 50; i++) {
      const up = await fetch(`http://localhost:${port}/v2/`).then(
        ({ ok }) => ok,
        () => false,
      );
      if (up) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    madeEdgeNetwork =
      spawnSync("docker", ["network", "inspect", EDGE_PROJECT], { stdio: "ignore" }).status !== 0;
    const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
    fakeBin(work, {
      // The edge of this test, and not one this computer may have.
      docker: [
        "#!/bin/sh",
        'if [ "$1" = compose ] && [ "$2" = -p ] && [ "$3" = opscrew-edge ]; then',
        `  shift 3; exec "${real}" compose -p ${TEST_EDGE_PROJECT} "$@"`,
        "fi",
        `exec "${real}" "$@"`,
      ].join("\n"),
    });
    for (const tool of ["dotenvx", "git-crypt"] as const) {
      const folder = join(sealing, `other-${tool}`);
      mkdirSync(folder);
      writeFileSync(join(folder, FILE), "OTHER=1\n");
      tools(
        folder,
        tool === "dotenvx"
          ? `dotenvx encrypt -f ${FILE} && cp .env.keys key && cp ${FILE} sealed`
          : `git init -q . && git config user.name T && git config user.email t@example.com && git-crypt init && git-crypt export-key key && echo '${FILE} filter=git-crypt diff=git-crypt' > .gitattributes && git add . && git commit -qm x && git cat-file blob HEAD:${FILE} > sealed`,
      );
      const [content, key] = [
        readFileSync(join(folder, "sealed")),
        readFileSync(join(folder, "key")),
      ];
      others.set(tool, await sharedKeyFor(tool, { file: FILE, content, key }));
    }
    untaggedBefore = untagged();
  }, 900_000);

  afterAll(() => {
    const quiet = (...args: string[]) => spawnSync("docker", args, { stdio: "ignore" });
    for (const project of [APP, TEST_EDGE_PROJECT]) {
      for (const [list, remove] of [
        [
          ["ps", "-aq"],
          ["rm", "-f", "-v"],
        ],
        [
          ["volume", "ls", "-q"],
          ["volume", "rm"],
        ],
        [
          ["network", "ls", "-q"],
          ["network", "rm"],
        ],
      ] as const) {
        const ids = spawnSync(
          "docker",
          [...list, "--filter", `label=com.docker.compose.project=${project}`],
          { encoding: "utf8" },
        )
          .stdout.split("\n")
          .filter(Boolean);
        if (ids.length > 0) quiet(...remove, ...ids);
      }
    }
    quiet("rm", "-f", "-v", REGISTRY);
    if (madeEdgeNetwork) quiet("network", "rm", EDGE_PROJECT);
    const own = spawnSync("docker", ["images", "-q", imageBase], { encoding: "utf8" });
    for (const id of new Set(own.stdout.split("\n").filter(Boolean))) quiet("rmi", "-f", id);
    quiet("rmi", "-f", TOOLS_IMAGE);
    for (const image of pulled) quiet("rmi", image);
    for (const folder of [work, sealing]) {
      if (folder !== "") rmSync(folder, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[])(
    "GitLab's whole deploy, rollback, failure and cancellation from a file of %s",
    async (tool) => {
      const { path, seal, giveKeys, giveWrongKey } = sealer(tool);
      const plan = planFor(path, "gitlab-ci");
      const repo = repository(`gitlab-${tool}`, plan, path);
      const jobs = parseAllDocuments(repo.workflow).at(-1)?.toJS() as Record<
        string,
        { script: string[]; after_script: string[] }
      >;
      const job = async (
        name: "deploy" | "rollback",
        env: Record<string, string>,
        until?: () => boolean,
      ) => {
        const shared = {
          CI_REGISTRY: imageBase.split("/")[0] ?? "",
          CI_REGISTRY_IMAGE: imageBase,
          CI_REGISTRY_USER: "gitlab-ci-token",
          CI_JOB_TOKEN: "job-token",
          OPSCREW_APP_ENV: DATABASE,
          ...env,
        };
        const script = await run(jobs[name]?.script.join("\n") ?? "", repo.root, shared, until);
        const after = await run(jobs[name]?.after_script.join("\n") ?? "", repo.root, {
          ...shared,
          CI_JOB_STATUS:
            until !== undefined ? "canceled" : script.status === 0 ? "success" : "failed",
        });
        return { ...script, after };
      };
      const first = await seal(newValues());
      const second = await seal(newValues());
      const third = await seal(newValues());
      const all = [first, second, third].map(({ values }) => values);
      const commits = [first, second, third].map(({ content }) => content);
      expect(new Set(commits.map(sha)).size).toBe(3);

      const v1 = appImage(`${tool.toLowerCase()}-1`, repo.commit(first.content), true);
      /** Nothing of the server may change, and no value may show. */
      const refused = async (why: RegExp, env: Record<string, string> = { APP_IMAGE: v1 }) => {
        const before = serverState();
        const { status, log } = await job("deploy", env);
        expect(status, log).not.toBe(0);
        expect(log).toMatch(why);
        expect(log).toContain("nothing changed");
        expect(serverState()).toBe(before);
      };
      noKeys();
      await refused(/The runner has no |age key \(.*\) is missing/);
      giveWrongKey();
      await refused(/doesn't open |could not decrypt /);

      giveKeys();
      const deployed = await job("deploy", { APP_IMAGE: v1 });
      expect(deployed.status, deployed.log).toBe(0);
      expect(appRunsWith()).toMatchObject({
        ...first.values.env,
        DATABASE_URL: DATABASE.slice(13),
      });

      // A file somebody cut off, decrypted or changed; the deploy reads the checkout.
      for (const broken of [
        first.content.subarray(0, Math.floor(first.content.length * 0.6)),
        Buffer.from(first.values.dotenv),
        changed(first.content),
      ]) {
        repo.write(broken);
        await refused(/./);
      }
      nothingLeft(all, []);

      const v2 = appImage(`${tool.toLowerCase()}-2`, repo.commit(second.content), true);
      const replaced = await job("deploy", { APP_IMAGE: v2 });
      expect(replaced.status, replaced.log).toBe(0);
      expect(appRunsWith()).toMatchObject(second.values.env);

      // The checkout has the newest file: the rollback takes the one of the version's own commit.
      const back = await job("rollback", { OPSCREW_ROLLBACK_TO: v1.split("@")[1] ?? "" });
      expect(back.status, back.log).toBe(0);
      expect(appRunsWith()).toMatchObject(first.values.env);
      nothingLeft(all, [v1, v2]);

      // A version that never gets healthy: it fails, and then another one is cancelled while it waits.
      const v3 = appImage(`${tool.toLowerCase()}-3`, repo.commit(third.content), false);
      const failed = await job("deploy", { APP_IMAGE: v3 });
      expect(failed.status).not.toBe(0);
      expect(failed.after.log).toContain(
        "The deploy failed; OpsCrew restored the previous version.",
      );
      expect(appRunsWith()).toMatchObject(first.values.env);
      nothingLeft(all, [v3]);

      const started = () => {
        const env = join(appFolder(), "app.env");
        const ids = docker(["ps", "-q", "--filter", `label=com.docker.compose.project=${APP}`])
          .split("\n")
          .filter(Boolean);
        return (
          existsSync(env) &&
          readFileSync(env, "utf8").includes(third.values.secrets[0] ?? "") &&
          // The deploy may have replaced one of them since: that one is not there to ask.
          ids.some(
            (id) =>
              spawnSync("docker", ["inspect", "--format", "{{.Config.Image}}", id], {
                encoding: "utf8",
              }).stdout.trim() === v3,
          )
        );
      };
      const cancelled = await job("deploy", { APP_IMAGE: v3 }, started);
      expect(cancelled.status).not.toBe(0);
      expect(cancelled.after.log).toContain("OpsCrew restored the previous version.");
      expect(appRunsWith()).toMatchObject(first.values.env);
      expect(readFileSync(join(appFolder(), ENCRYPTED_ENV_NAMES_FILE), "utf8")).toBe(
        "API_TOKEN\nNOTE\nSIGNING_KEY\n",
      );
      nothingLeft(all, [v1, v2, v3]);
    },
    1_200_000,
  );

  it.each(
    HOSTS.flatMap((host) =>
      (Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[]).map((tool) => [host, tool] as const),
    ),
  )(
    "%s's step gives the app the values of a file of %s, in a deploy and a rollback",
    async (host, tool) => {
      rmSync(appFolder(), { recursive: true, force: true });
      const made = sealer(tool);
      const plan = planFor(made.path, host);
      const repo = repository(`${host}-${tool}`, plan, made.path);
      const { jobs } = parse(repo.workflow) as {
        jobs: Record<
          string,
          { steps: { env?: Record<string, unknown>; run?: string; id?: string }[] }
        >;
      };
      const upload = Object.values(jobs)
        .flatMap(({ steps }) => steps)
        .find(({ id }) => id === "upload");
      expect(upload?.run).toBeDefined();
      const output = join(work, "tmp", "outputs");
      const upStep = (env: Record<string, string>) => {
        const names = Object.fromEntries(Object.keys(upload?.env ?? {}).map((name) => [name, ""]));
        return run(upload?.run ?? "", repo.root, {
          ...names,
          GITHUB_WORKSPACE: repo.root,
          GITHUB_OUTPUT: output,
          GITHUB_ENV: output,
          GITHUB_STEP_SUMMARY: output,
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: String(step + 1),
          OPSCREW_APP_ENV: DATABASE,
          MODE: "deploy",
          ...env,
        });
      };
      /** `app.env` as Compose reads it. */
      const given = () => {
        const compose = join(work, "tmp", "read.yaml");
        writeFileSync(
          compose,
          `services:\n  app:\n    image: x\n    env_file: ${join(appFolder(), "app.env")}\n`,
        );
        const config = docker(["compose", "-f", compose, "config", "--format", "json"]);
        rmSync(compose);
        return (
          JSON.parse(config) as { services: { app: { environment: Record<string, string> } } }
        ).services.app.environment;
      };
      // `config` writes each `$` twice, as a Compose file has to.
      const written = ({ env }: Values) =>
        Object.fromEntries(
          Object.entries(env).map(([name, value]) => [name, value.replaceAll("$", "$$$$")]),
        );
      const first = await made.seal(newValues());
      const second = await made.seal(newValues());
      const all = [first.values, second.values];
      const tag = `${imageBase}:${repo.commit(first.content)}`;
      const now = `${imageBase}:${repo.commit(second.content)}`;

      made.giveWrongKey();
      const wrong = await upStep({ TAG: now });
      expect(wrong.status, wrong.log).not.toBe(0);
      expect(wrong.log).toContain("nothing changed");
      expect(existsSync(appFolder())).toBe(false);

      made.giveKeys();
      const deployed = await upStep({ TAG: now });
      expect(deployed.status, deployed.log).toBe(0);
      expect(given()).toMatchObject(written(second.values));
      const back = await upStep({ TAG: tag, MODE: "rollback" });
      expect(back.status, back.log).toBe(0);
      expect(given()).toMatchObject(written(first.values));
      nothingLeft(all, []);
    },
    300_000,
  );
});
