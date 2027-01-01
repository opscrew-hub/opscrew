// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in the test's programs and values.
/**
 * Builds on real Docker whose secret comes from the repository's encrypted file (feature 127,
 * T12706, SC-12705). The scripts are the rendered pipelines' own, run as a runner machine runs
 * them, each job with a new Buildx builder as `setup-buildx-action` makes it:
 * - GitHub's build of the user's own Dockerfile, which pushes the finished image;
 * - GitHub's build with Railpack, from its plan to the image the seal starts from;
 * - GitLab's build job;
 * - GitHub's build with Railpack of a plan without an encrypted file, whose secrets the Git host has,
 *   to the finished image. `build-push-action`'s steps run as the same `docker buildx build`, without
 *   GitHub's cache.
 *
 * After each, no value may be in any layer, configuration or provenance in the registry, in the
 * layers of the build's cache (the folder the job keeps on the machine, and the builder's own), in
 * the image's history, in a log or in any other file. A file that changed gives the next image its
 * new value, and one that didn't is not built again.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1, and on x86-64, where the test's Railpack is from.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { generateAgeIdentity } from "@opscrew/core";
import { ageEncrypt } from "@opscrew/core/testing";
import { CICD_HOSTS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { withBuild } from "./__fixtures__/plans";
import { skipReason } from "./__fixtures__/sh";
import { RAILPACK_NAME_ONLY } from "./build";
import { renderWorkflowFiles } from "./index";

const reason =
  skipReason() ?? (process.arch === "x64" ? undefined : "its Railpack is the one for x86-64");
if (reason) console.warn(`[iac-templates] skipping the builds from an encrypted file: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `encbuild${RUN}`;
const REGISTRY = `opscrew-encbuild-registry-${RUN}`;
const REGISTRY_IMAGE =
  "registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586";
const ENV_FILE = ".env.production";
/**
 * What the finished image has, and what only a stage before it has: the searches have to find both.
 * The Dockerfile, which the provenance has as a whole, writes them in two parts ({@link writes}).
 */
const LAYER = `in-the-image-${RUN}`;
const STAGE = `in-a-stage-${RUN}`;
const writes = (text: string) => `printf '%s%s' ${text.slice(0, 5)} ${text.slice(5)}`;

const identity = generateAgeIdentity(undefined, { postQuantum: false });
/** A value of `bytes` bytes, as long as no other one here: its length is all an image may tell. */
const value = (bytes: number) => randomBytes(bytes).toString("hex");

let work = "";
let registry = "";
let untaggedBefore = "";
const pulled: string[] = [];
const secrets: string[] = [];
const logs: string[] = [];
/** The pipelines of the repositories here: Railpack copies the whole repository into the image. */
const pipelines: string[] = [];
const builders = new Set<string>();

/** Images without a name; one pulled by its digest has no tag either, but it has its repository. */
const untagged = () =>
  docker(["images", "--no-trunc", "--format", "{{.Repository}} {{.ID}}"])
    .split("\n")
    .filter((line) => line.startsWith("<none> "))
    .join("\n");

/** The bytes of a blob as they were before their compression. */
function opened(bytes: Buffer): Buffer {
  if (bytes.length > 4 && bytes[0] === 0x1f && bytes[1] === 0x8b) return gunzipSync(bytes);
  if (bytes.length > 4 && bytes.readUInt32LE(0) === 0xfd2fb528) return zstdDecompressSync(bytes);
  return bytes;
}

/** The files under `folder` that have one of `texts`, compressed ones too. */
function holding(folder: string, texts: readonly string[]): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => {
      const bytes = opened(readFileSync(file));
      return texts.some((text) => bytes.includes(text));
    });
}

/** The files of {@link holding} that have `text` outside the repositories' own pipelines. */
function besidesPipelines(files: readonly string[], text: string): string[] {
  return files.filter((file) => {
    let rest = opened(readFileSync(file)).toString("latin1");
    for (const pipeline of pipelines) {
      rest = rest.replaceAll(Buffer.from(pipeline).toString("latin1"), "");
    }
    return rest.includes(text);
  });
}

/** Everything the registry has: each pushed layer, configuration, manifest, SBOM and provenance. */
function pushed<T>(look: (folder: string) => T): T {
  const folder = mkdtempSync(join(tmpdir(), "opscrew-encbuild-pushed-"));
  try {
    docker(["cp", `${REGISTRY}:/var/lib/registry`, folder]);
    return look(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Without `file` the plan has no encrypted file; `more` are further secret build values. */
function planFor(
  provider: DeployPlan["cicd"]["provider"],
  builder: "own-dockerfile" | "railpack",
  { file = true, more = [] }: { file?: boolean; more?: string[] } = {},
) {
  const base = withBuild(testPlan(), builder, { language: "node", version: "22" });
  const { registry: kind, workflowPath } = CICD_HOSTS[provider];
  const mark = { secret: true, source: "user", buildSecret: true };
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      name: APP,
      env: [
        { name: "API_TOKEN", secret: true, source: "user" },
        { name: "NPM_TOKEN", ...mark },
        { name: "STORED_TOKEN", ...mark },
        ...more.map((name) => ({ name, ...mark })),
      ],
    },
    services: [],
    dns: { provider: "none", proxied: false },
    security: { ...base.security, imageScan: false },
    cicd: {
      ...base.cicd,
      provider,
      registry: kind,
      workflowPath: workflowPath([]),
      branch: "main",
    },
    environment: {
      ...base.environment,
      runner: "host",
      runnerHost: { name: "builder", arch: "amd64" },
      build: "runner",
      ...(file ? { encryptedEnvFile: ENV_FILE } : {}),
    },
  });
}

/** What the build tells of its secrets: how long each is, and a name of its own for each run. */
const TOLD = (folder: string) =>
  `printf '%s %s' "\${#NPM_TOKEN}" "\${#STORED_TOKEN}" > ${folder}/size && cat /proc/sys/kernel/random/uuid > ${folder}/built`;

const DOCKERFILE = [
  `# syntax=${IMAGES.dockerfileSyntax.ref}`,
  `FROM ${IMAGES.busybox.ref} AS build`,
  `RUN ${writes(STAGE)} > /stage && mkdir /out`,
  `RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN --mount=type=secret,id=STORED_TOKEN,env=STORED_TOKEN ${TOLD("/out")}`,
  `FROM ${IMAGES.busybox.ref}`,
  `RUN ${writes(LAYER)} > /layer`,
  "COPY --from=build /out /app",
  "USER 1000:1000",
  'CMD ["true"]',
  "",
].join("\n");

/** A repository with `plan`'s pipeline, and the app's files. */
function repository(name: string, plan: DeployPlan, files: Record<string, string>) {
  const root = join(work, "repos", name);
  const workflow = renderWorkflowFiles(plan, testContext({ github: { owner: "acme", repo: APP } }));
  const all = Object.fromEntries(workflow.map(({ path, content }) => [path, content]));
  for (const [path, content] of Object.entries({ ...all, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  pipelines.push(...Object.values(all));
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
  git("remote", "add", "origin", `https://github.com/acme/${APP}.git`);
  /** Commits the file with `values`, encrypted for the runner; without any, the app's files alone. */
  const commit = (values: Record<string, string>) => {
    secrets.push(...Object.values(values));
    const text = Object.entries(values)
      .map(([variable, one]) => `${variable}=${one}\n`)
      .join("");
    if (text !== "") {
      writeFileSync(join(root, ENV_FILE), ageEncrypt(Buffer.from(text), [identity.recipient]));
    }
    git("add", "-A", "-f");
    git("commit", "-q", "-m", "values");
    return git("rev-parse", "HEAD");
  };
  return { root, content: workflow[0]?.content ?? "", commit };
}

/** `script` with the server's folders in this test's, and the app's registry here, not Railpack's. */
const inWork = (script: string) =>
  script
    .replaceAll("/srv/", `${join(work, "srv")}/`)
    .replace(/\bghcr\.io(?=\/(?!railwayapp\/))/g, registry);

/** Runs `script` as the runner does; no line of the log but the ones that say what to hide counts. */
function run(script: string, cwd: string, env: Record<string, string>) {
  const { status, stdout, stderr } = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", inWork(script)],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: `${join(work, "tmp", "bin")}:${process.env.PATH ?? ""}`,
        HOME: join(work, "home"),
        TMPDIR: join(work, "tmp"),
        RUNNER_TEMP: join(work, "tmp"),
        RUNNER_TOOL_CACHE: join(work, "tools"),
        ...env,
      },
    },
  );
  const log = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("::add-mask::"))
    .join("\n");
  logs.push(log);
  return { status, log };
}

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  run?: string;
}

/** What `build-push-action` runs for its inputs `given`, whose cache is GitHub's own. */
function buildPush(given: Record<string, string>, cwd: string, env: Record<string, string>) {
  const { context = ".", file, push, tags, provenance, sbom, secrets: values, ...rest } = given;
  const known = ["build-args", "cache-from", "cache-to"];
  expect(Object.keys(rest).filter((name) => !known.includes(name))).toEqual([]);
  expect(push).toBe("true");
  const lines = (text = "") => text.split("\n").filter((line) => line.trim() !== "");
  const metadata = join(work, "tmp", "metadata.json");
  const secret: Record<string, string> = {};
  const args = ["--push", "--metadata-file", metadata, "--tag", tags ?? "", "--file", file ?? ""];
  for (const line of lines(rest["build-args"])) args.push("--build-arg", line);
  for (const line of lines(values)) {
    const at = line.indexOf("=");
    const name = line.slice(0, at);
    secret[`GIVEN_${name}`] = line.slice(at + 1);
    args.push("--secret", `id=${name},env=GIVEN_${name}`);
  }
  args.push(`--provenance=${provenance}`, `--sbom=${sbom ?? "false"}`, context);
  const words = args.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
  const done = run(`docker buildx build ${words}`, cwd, { ...env, ...secret });
  const digest =
    done.status === 0
      ? (JSON.parse(readFileSync(metadata, "utf8"))["containerimage.digest"] as string)
      : "";
  rmSync(metadata, { force: true });
  return { ...done, digest };
}

/**
 * GitHub's build job with a builder of its own: up to the step that builds the image from the file's
 * secrets, and in a plan without the file up to the finished image (`push`).
 */
function githubBuild(
  repo: ReturnType<typeof repository>,
  commit: string,
  stored: string,
  o: {
    /** The step whose failure is expected, and then the log is the result. */
    failsAt?: string;
    /** What the secret has once the build is planned. */
    later?: string;
  } = {},
): string {
  const { jobs } = parse(repo.content) as { jobs: { build: { steps: Step[] } } };
  const steps = jobs.build.steps;
  const opens = steps.findIndex((step) => step.run?.includes("docker buildx build") === true);
  const last = opens < 0 ? steps.findIndex(({ id }) => id === "push") : opens;
  expect(last).toBeGreaterThan(0);
  const builder = `opscrew-encbuild-${RUN}-${builders.size}`;
  const config = join(work, "tmp", "buildkitd.toml");
  writeFileSync(config, `[registry."${registry}"]\n  http = true\n`);
  docker(
    ["buildx", "create", "--name", builder, "--driver", "docker-container", "--bootstrap"].concat([
      "--driver-opt",
      "network=host,provenance-add-gha=false",
      "--buildkitd-config",
      config,
    ]),
    { env: { ...process.env, HOME: join(work, "home") } },
  );
  builders.add(builder);
  const outputs: Record<string, { outputs: Record<string, string> }> = {};
  const given = stored.includes("=") ? stored : `STORED_TOKEN=${stored}\n`;
  const text = (raw: unknown) =>
    String(raw).replace(/\$\{\{(.*?)\}\}/g, (_, expression: string) =>
      String(
        runInNewContext(expression, {
          steps: outputs,
          secrets: { OPSCREW_BUILD_SECRETS: outputs.prepare ? (o.later ?? given) : given },
          github: { sha: commit },
          runner: { temp: join(work, "tmp") },
        }) ?? "",
      ),
    );
  let done = { status: 0 as number | null, log: "" };
  try {
    for (const step of steps.slice(0, last + 1)) {
      const builds = step.uses?.startsWith("docker/build-push-action@") === true;
      if (step.run === undefined && !builds) continue;
      // The settings of its own are this test's HOME.
      if (step.name?.startsWith("Keep this job's Docker")) continue;
      const output = join(work, "tmp", "output");
      writeFileSync(output, "");
      const env = {
        BUILDX_BUILDER: builder,
        GITHUB_OUTPUT: output,
        GITHUB_PATH: join(work, "tmp", "path"),
        GITHUB_STEP_SUMMARY: join(work, "tmp", "summary"),
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: `acme/${APP}`,
        GITHUB_SHA: commit,
        GITHUB_RUN_ID: "7",
        RUNNER_OS: "Linux",
        ...Object.fromEntries(Object.entries(step.env ?? {}).map(([name, v]) => [name, text(v)])),
      };
      if (builds) {
        const inputs = Object.entries(step.with ?? {}).map(([name, v]) => [name, text(v)]);
        const built = buildPush(Object.fromEntries(inputs), repo.root, env);
        done = built;
        writeFileSync(output, `digest=${built.digest}\n`);
      } else done = run(step.run ?? "", repo.root, env);
      if (step.id !== undefined && step.id === o.failsAt) {
        expect(done.status, done.log).not.toBe(0);
        rmSync(output);
        return done.log;
      }
      expect(done.status, done.log).toBe(0);
      if (step.id !== undefined) {
        outputs[step.id] = {
          outputs: Object.fromEntries(
            readFileSync(output, "utf8")
              .split("\n")
              .filter((line) => line.includes("="))
              .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
          ),
        };
      }
      rmSync(output);
    }
    // The builder's own snapshots aren't compressed. They have the stage, so the search looks there.
    const inBuilder = (texts: readonly string[]) =>
      spawnSync(
        "docker",
        ["exec", "-i", `buildx_buildkit_${builder}0`, "grep", "-rlaF", "-f", "-"].concat(
          "/var/lib/buildkit",
        ),
        { input: `${texts.join("\n")}\n`, encoding: "utf8" },
      ).stdout.trim();
    expect(inBuilder([STAGE])).not.toBe("");
    expect(inBuilder(secrets)).toBe("");
  } finally {
    docker(["buildx", "rm", "--force", builder], {
      env: { ...process.env, HOME: join(work, "home") },
    });
  }
  const { digest = "" } = outputs[steps[last]?.id ?? ""]?.outputs ?? {};
  expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  return `${registry}/acme/${APP}@${digest}`;
}

/** What the image says of its build's secrets ({@link TOLD}). */
function told(image: string): { size: string; built: string } {
  const read = (file: string) =>
    docker(["run", "--rm", "--entrypoint", "cat", image, `/app/${file}`]);
  return { size: read("size"), built: read("built") };
}

/** No value is anywhere but in the encrypted file. */
function nothingLeft(image: string): void {
  expect(pushed((folder) => holding(folder, secrets))).toEqual([]);
  expect(holding(work, secrets)).toEqual([]);
  const said = `${docker(["history", "--no-trunc", image])}${docker(["inspect", image])}`;
  for (const secret of secrets) {
    expect(said.includes(secret)).toBe(false);
    for (const log of logs) expect(log.includes(secret)).toBe(false);
  }
  // Nor does the image say which encrypted file its build read.
  expect(said).not.toContain("BUILDKIT_SANDBOX_HOSTNAME");
  expect(said).not.toMatch(/opscrew-[0-9a-f]{40}/);
  expect(docker(["ps", "-aq", "--filter", `ancestor=${IMAGES.nodeAlpine.ref}`])).toBe("");
}

describe.skipIf(Boolean(reason))("builds with secrets of the encrypted file (T12706)", () => {
  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "opscrew-encbuild-"));
    for (const folder of ["home", "tmp", "tools"]) mkdirSync(join(work, folder));
    const keys = join(work, "srv", "runners", APP, ".sops");
    mkdirSync(keys, { recursive: true, mode: 0o700 });
    writeFileSync(join(keys, "age.key"), `${identity.identity}\n`, { mode: 0o600 });
    for (const image of [IMAGES.nodeAlpine.ref, IMAGES.busybox.ref, REGISTRY_IMAGE]) {
      if (hasImage(image)) continue;
      docker(["pull", "-q", image]);
      pulled.push(image);
    }
    untaggedBefore = untagged();
    docker(["run", "-d", "--name", REGISTRY, "-p", "127.0.0.1::5000", REGISTRY_IMAGE]);
    registry = `localhost:${docker(["port", REGISTRY, "5000/tcp"]).split(":").at(-1) ?? ""}`;
    for (let i = 0; i < 50; i++) {
      const up = await fetch(`http://${registry}/v2/`).then(
        ({ ok }) => ok,
        () => false,
      );
      if (up) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }, 300_000);

  afterAll(() => {
    const quiet = (...args: string[]) => spawnSync("docker", args, { stdio: "ignore" });
    quiet("rm", "-f", "-v", REGISTRY);
    const own = spawnSync("docker", ["images", "-q", `${registry}/acme/${APP}`], {
      encoding: "utf8",
    });
    for (const id of new Set(own.stdout.split("\n").filter(Boolean))) quiet("rmi", "-f", id);
    for (const image of pulled) quiet("rmi", image);
    if (work !== "") rmSync(work, { recursive: true, force: true });
  }, 120_000);

  it("GitHub's build of the user's own Dockerfile", () => {
    const repo = repository("github", planFor("github-actions", "own-dockerfile"), {
      Dockerfile: DOCKERFILE,
    });
    const stored = value(20);
    secrets.push(stored);
    const cache = join(work, "tools", "opscrew-build", APP);

    const first = repo.commit({ NPM_TOKEN: value(8), API_TOKEN: value(30) });
    const image = githubBuild(repo, first, stored);
    const before = told(image);
    expect(before.size).toBe("16 40");
    nothingLeft(image);
    // What the searches look through has the layers, and the cache every stage's.
    expect(pushed((folder) => holding(folder, [LAYER])).length).toBeGreaterThan(0);
    expect(pushed((folder) => holding(folder, [STAGE]))).toEqual([]);
    expect(holding(cache, [STAGE]).length).toBeGreaterThan(0);
    // The provenance is there, with the name of the secret and not its value.
    const provenance = docker([
      "buildx",
      "imagetools",
      "inspect",
      image,
      "--format",
      "{{json .Provenance}}",
    ]);
    expect(provenance).toContain("https://github.com/acme/");
    expect(provenance).toContain("NPM_TOKEN");
    for (const secret of secrets) expect(provenance.includes(secret)).toBe(false);

    // The same file: the step with the secret comes from the cache.
    expect(told(githubBuild(repo, first, stored)).built).toBe(before.built);

    const second = repo.commit({ NPM_TOKEN: value(12), API_TOKEN: value(30) });
    const next = githubBuild(repo, second, stored);
    const after = told(next);
    expect(after.size).toBe("24 40");
    expect(after.built).not.toBe(before.built);
    nothingLeft(next);
    expect(untagged()).toBe(untaggedBefore);
  }, 1_200_000);

  /** An app of Node that Railpack builds, whose build says what it got of its secrets. */
  const railpackApp = () => {
    const build = [
      'const { mkdirSync, writeFileSync } = require("node:fs");',
      `mkdirSync("out", { recursive: true });`,
      'const length = (name) => (process.env[name] ?? "").length;',
      `writeFileSync("size", \`\${length("NPM_TOKEN")} \${length("STORED_TOKEN")}\`);`,
      'writeFileSync("built", require("node:crypto").randomUUID());',
      `writeFileSync("stage", ${JSON.stringify(STAGE)});`,
    ].join("\n");
    return {
      "package.json": `${JSON.stringify({ name: "shop", version: "1.0.0", scripts: { build: "node build.js", start: "node index.js" } })}\n`,
      "build.js": `${build}\n`,
      "index.js": "setInterval(() => {}, 1000);\n",
    };
  };

  it("GitHub's build with Railpack", () => {
    const repo = repository("railpack", planFor("github-actions", "railpack"), railpackApp());
    const stored = value(20);
    secrets.push(stored);
    const first = repo.commit({ NPM_TOKEN: value(9), API_TOKEN: value(30) });
    const image = githubBuild(repo, first, stored);
    const before = told(image);
    expect(before.size).toBe("18 40");
    nothingLeft(image);
    const second = repo.commit({ NPM_TOKEN: value(13), API_TOKEN: value(30) });
    const next = githubBuild(repo, second, stored);
    expect(told(next).size).toBe("26 40");
    nothingLeft(next);
  }, 1_800_000);

  it("GitHub's build with Railpack of secrets the Git host has, without an encrypted file", () => {
    const plan = planFor("github-actions", "railpack", { file: false });
    const repo = repository("railpack-stored", plan, railpackApp());
    const commit = repo.commit({});
    const [npm, stored] = [value(9), value(20)];
    secrets.push(npm, stored);
    const both = `NPM_TOKEN=${npm}\nSTORED_TOKEN=${stored}\n`;
    const image = githubBuild(repo, commit, both);
    expect(told(image).size).toBe("18 40");
    nothingLeft(image);
    const provenance = docker(
      ["buildx", "imagetools", "inspect", image].concat(["--format", "{{json .Provenance}}"]),
    );
    expect(provenance).toContain("buildkit");
    for (const secret of secrets) expect(provenance.includes(secret)).toBe(false);

    // One isn't stored: the log says so, and the build has nothing in its place.
    const without = githubBuild(repo, commit, `NPM_TOKEN=${npm}\n`);
    expect(told(without).size).toBe("18 0");
    expect(logs.join("\n")).toContain("::warning::STORED_TOKEN is a secret build value");
    // One that Railpack's plan names and the build doesn't get: no image.
    const gone = githubBuild(repo, commit, both, {
      failsAt: "railpack",
      later: `NPM_TOKEN=${npm}\n`,
    });
    expect(gone).toMatch(/STORED_TOKEN.*not found/);
    // The text that stands for a value while Railpack plans is in no image of any build here, but
    // for the repository's own pipeline, which writes it.
    pushed((folder) => {
      const files = holding(folder, [RAILPACK_NAME_ONLY]);
      expect(files.length).toBeGreaterThan(0);
      expect(besidesPipelines(files, RAILPACK_NAME_ONLY)).toEqual([]);
    });

    // Railpack would take this one's text as the build's command, so nothing is built.
    const setting = planFor("github-actions", "railpack", {
      file: false,
      more: ["RAILPACK_BUILD_CMD"],
    });
    const other = repository("railpack-setting", setting, railpackApp());
    const log = githubBuild(other, other.commit({}), `${both}RAILPACK_BUILD_CMD=${npm}\n`, {
      failsAt: "prepare",
    });
    expect(log).toContain("::error::Railpack reads a secret build value");
    nothingLeft(image);
  }, 1_800_000);

  it("GitLab's build job", () => {
    const repo = repository("gitlab", planFor("gitlab-ci", "own-dockerfile"), {
      // Another stage than GitHub's: this Docker's own builder keeps its layers.
      Dockerfile: DOCKERFILE.replace(writes(STAGE), writes(`${STAGE}-gitlab`)),
    });
    const jobs = parseAllDocuments(repo.content).at(-1)?.toJS() as Record<
      string,
      { script: string[] }
    >;
    const stored = value(20);
    secrets.push(stored);
    const build = (commit: string) => {
      const { status, log } = run(jobs.build?.script.join("\n") ?? "", repo.root, {
        CI_REGISTRY: registry,
        CI_REGISTRY_IMAGE: `${registry}/acme/${APP}`,
        CI_REGISTRY_USER: "gitlab-ci-token",
        CI_JOB_TOKEN: "job-token",
        CI_COMMIT_SHA: commit,
        OPSCREW_BUILD_SECRETS: `STORED_TOKEN=${stored}\n`,
      });
      expect(status, log).toBe(0);
      const made = readFileSync(join(repo.root, "build.env"), "utf8");
      return /^APP_IMAGE=(.+)$/m.exec(made)?.[1] ?? "";
    };
    const first = repo.commit({ NPM_TOKEN: value(10), API_TOKEN: value(30) });
    const image = build(first);
    const before = told(image);
    expect(before.size).toBe("20 40");
    nothingLeft(image);
    expect(told(build(first)).built).toBe(before.built);
    const second = repo.commit({ NPM_TOKEN: value(14), API_TOKEN: value(30) });
    const next = build(second);
    expect(told(next).size).toBe("28 40");
    nothingLeft(next);
  }, 1_200_000);
});
