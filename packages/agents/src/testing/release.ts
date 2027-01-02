/**
 * An app its user releases (feature 123), as `opscrew provision` leaves it: a real repository with the
 * committed deployment files, this computer's records, and a server that answers `opscrew release`'s
 * scripts from a few values. Git is real, except for the push.
 */
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Duplex } from "node:stream";
import { gunzipSync } from "node:zlib";
import type {
  CommandOptions,
  CommandResult,
  CommandRunner,
  FetchLike,
  StreamRunner,
} from "@opscrew/contracts";
import { NodeCommandRunner, OpsCrewError } from "@opscrew/core";
import {
  type RunKind,
  releaseFactsScript,
  releaseVersionsScript,
  serverLoginsScript,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { deploymentFiles, recordedRenderContext } from "../provision/render";
import { testFolder } from "../publish/__fixtures__/repo";
import type { ReleaseOptions } from "../release/run";
import { signedRecordScript } from "../release/signed/record";
import { updateServerAddresses, writeRenderedFiles } from "../shared";
import { CF_V4, CF_V6, SERVER_IPV4, testPlan } from "./deploy";
import { createTestPhaseDeps } from "./deps";

/** `plan` with no pipeline, built from the repository's own Dockerfile. */
export function releasedPlan(plan: DeployPlan = testPlan()): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      build: {
        builder: "own-dockerfile",
        chosen: "user",
        reason: "The test chose it.",
        runtime: { language: "other" },
        probe: "wget",
      },
    },
    environment: { deploySource: { from: "main" }, runner: "none", secrets: "server" },
    deployment: { ...plan.deployment, lastApplyAt: "2027-01-01T10:00:00.000Z" },
  });
}

/** The public half of the server's host key. */
const HOST_KEY = Buffer.from("the host key of the test's server").toString("base64");

/** Cloudflare's public addresses, the one thing a check of the files may ask for. */
export const cloudflareRangesOnly: FetchLike = async (input) => {
  const url = String(input);
  if (!url.endsWith("/client/v4/ips")) throw new Error(`Unexpected network call: ${url}`);
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result: { ipv4_cidrs: CF_V4, ipv6_cidrs: CF_V6, etag: "x" },
  });
};

/**
 * The project of `plan` in a real repository with one commit, and deps on it with `runner`. The
 * deployment files are the ones provision renders.
 */
export async function releaseProject(
  plan: DeployPlan,
  o: {
    runner?: CommandRunner;
    files?: Record<string, string>;
    env?: Record<string, string | undefined>;
    address?: string;
    version?: string;
    fetch?: FetchLike;
    /** The public addresses of the proxy in front of the app, as provision read them. */
    ranges?: readonly string[];
  } = {},
) {
  const folder = await testFolder({
    Dockerfile: "FROM busybox\n",
    ".gitignore": ".opscrew/\n",
    ...o.files,
  });
  // OpsCrew's records stay out of Git, as in a real project.
  folder.commit = async (message, files = {}) => {
    await folder.write(files);
    await folder.git(["add", "-A"]);
    await folder.git(["commit", "-q", "-m", message]);
    return folder.git(["rev-parse", "HEAD"]);
  };
  const deps = await createTestPhaseDeps({
    root: folder.root,
    env: { ...folder.env, ...o.env },
    runner: o.runner ?? new NodeCommandRunner(),
    fetch: o.fetch ?? cloudflareRangesOnly,
    ...(o.version === undefined ? {} : { version: o.version }),
  });
  await folder.git(["init", "-q"]);
  await folder.git(["remote", "add", "origin", "https://github.com/acme/shop.git"]);
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await updateServerAddresses(deps.paths, (known) => ({
    ...known,
    deployment: { ipv4: o.address ?? SERVER_IPV4 },
  }));
  if (o.address === undefined) {
    await mkdir(dirname(deps.paths.files.knownHosts), { recursive: true });
    await writeFile(deps.paths.files.knownHosts, `${SERVER_IPV4} ssh-ed25519 ${HOST_KEY}\n`);
  }
  /** Writes the deployment files, from what the folder and this computer's records have now. */
  const provision = async () => {
    const { context, values } = await recordedRenderContext(deps, plan, {
      github: { owner: "acme", repo: "shop" },
    });
    const files = deploymentFiles(
      plan,
      plan.dns.proxied
        ? {
            ...context,
            cloudflare: { zoneId: "b".repeat(32) },
            edge: { dnsZoneId: 7, dnsZoneName: "example.com" },
            cloudflareRanges: o.ranges ?? [...CF_V4, ...CF_V6],
          }
        : context,
      values,
    );
    await writeRenderedFiles(folder.root, files, { version: deps.version });
  };
  await provision();
  const first = await folder.commit("The app, and its deployment files");
  const remove = () => rm(folder.outside, { recursive: true, force: true, maxRetries: 5 });
  return { folder, deps, first, remove, provision };
}

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** The script an ssh command runs, and what follows it on stdin. */
function remoteScript(args: readonly string[], input = ""): { script: string; rest: string } {
  const command = args.at(-1) ?? "";
  const bytes = /^umask 077; f=.*dd bs=1 count=(\d+)/.exec(command)?.[1];
  if (bytes === undefined) return { script: command, rest: input };
  const all = Buffer.from(input);
  return {
    script: all.subarray(0, Number(bytes)).toString(),
    rest: all.subarray(Number(bytes)).toString(),
  };
}

const digestOf = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** One file of a tar archive. */
function tarFile(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(`${Buffer.byteLength(content).toString(8).padStart(11, "0")}\0`, 124);
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  body.write(content);
  return Buffer.concat([header, body]);
}

/** What `docker save` writes of an image whose configuration and manifest have these ids. */
export function savedImage(config: string, manifest: string, extra = "layer"): Buffer {
  const blob = (id: string) => `blobs/sha256/${id.replace("sha256:", "")}`;
  return Buffer.concat([
    tarFile("blobs/", ""),
    tarFile(blob(digestOf(extra)), extra),
    tarFile("index.json", JSON.stringify({ schemaVersion: 2, manifests: [{ digest: manifest }] })),
    tarFile("manifest.json", JSON.stringify([{ Config: blob(config), RepoTags: ["x"] }])),
    Buffer.alloc(1024),
  ]);
}

/** A version the fake server has started; `gone` once its image is. */
export interface FakeVersion {
  /** One hexadecimal digit, which the image's id repeats. */
  digit: string;
  commit?: string;
  subject?: string;
  gone?: boolean;
  kind?: RunKind | "before";
}

export const versionId = (digit: string): string => `sha256:${digit.repeat(64)}`;
export const versionImage = (digit: string): string =>
  `localhost/opscrew/shop:sha256-${digit.repeat(64)}`;

/** The app's server, and this computer's Docker: what each has, and everything asked of them. */
export class ReleaseFakes implements CommandRunner, StreamRunner {
  /** `releaseFactsScript`'s lines. */
  facts: Record<string, string> = {
    folder: "yes",
    git: "yes",
    flock: "yes",
    setsid: "yes",
    buildx: "yes",
    arch: "amd64",
    memory: "6000",
    disk: "40000",
    image: "",
  };
  /** How the next run ends: its exit code, or `cut` without one. */
  outcome = "0";
  /** False: a run that ends well leaves the version from before, as a deploy that is held back. */
  starts = true;
  /** What a run prints. */
  log = ["Starting the new version."];
  /** ssh ends before the run does, this many more times. */
  drops = 0;
  docker: "runs" | "missing" | "stopped" = "runs";
  architecture = "x86_64";
  /** `docker buildx inspect`'s platforms; empty when it doesn't name them. */
  platforms = "";
  readonly image = { config: digestOf("config"), manifest: digestOf("manifest") };
  /** Which of the two ids each side's Docker names the image by. */
  named: { computer: "config" | "manifest"; server: string } = {
    computer: "config",
    server: "manifest",
  };
  readonly scripts: { script: string; rest: string }[] = [];
  readonly pushes: { args: string[]; env: Record<string, string | undefined> }[] = [];
  readonly dockerCalls: { args: string[]; env: Record<string, string | undefined> }[] = [];
  /** What `docker load` got. */
  loaded: Buffer | undefined;
  /** Runs before each command on the server. */
  before: (script: string) => void = () => {};
  /** What a build on this computer prints. */
  buildLog: string[] = [];
  /** Runs while the image is built on this computer. */
  onBuild: (args: string[]) => Promise<void> = async () => {};
  /** The server's record of signed releases, in its own lines; `undefined` where none are set up. */
  signed: { now: string; looked?: string; releases: string[]; refusals: string[] } | undefined;
  /** Runs before each read of that record: what the server did since. */
  onLook: () => Promise<void> = async () => {};
  /** The versions the server knows, the newest release first. */
  versions: FakeVersion[] = [];
  /** The commit whose deployment files run, and the SHA-256 of its release script. */
  files: { commit: string; script: string } | undefined;
  /** The lines of the deploy user's authorized_keys. */
  logins: string[] = [];
  /** The repository the server has a copy of. */
  root: string | undefined;
  readonly #real = new NodeCommandRunner();
  readonly #plan: DeployPlan;
  #running: string | undefined;
  #image: string | undefined;

  constructor(plan: DeployPlan) {
    this.#plan = plan;
  }

  /** The scripts of the started runs. */
  get started() {
    return this.scripts.filter(({ script }) => script.includes("<< 'OPSCREW_RELEASE'"));
  }

  /** A run that goes on, or ended, before this command. */
  lastRun(commit: string, state: "running" | "0" | "1" | "cut", seen = false): void {
    Object.assign(this.facts, {
      runId: "0123456789abcdef",
      runCommit: commit,
      runBusy: state === "running" ? "yes" : "",
      runResult: state === "0" || state === "1" ? state : "",
    });
    if (seen) this.facts.runSeen = "yes";
    else delete this.facts.runSeen;
    this.#running = undefined;
    this.#image = undefined;
  }

  async run(
    command: string,
    args: readonly string[],
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    if (command === "ssh") return this.#ssh(args, options);
    if (command === "docker") return this.#docker([...args], options);
    // A signed release's tag goes where the project's own remote is.
    if (args.includes("push") && !args.some((arg) => arg.startsWith("refs/tags/"))) {
      this.pushes.push({ args: [...args], env: options.env ?? {} });
      return ok();
    }
    return this.#real.run(command, args, options);
  }

  /** The running version's digit, and its commit: as after a release of it. */
  runs(digit: string, commit: string): void {
    Object.assign(this.facts, { image: versionImage(digit), running: commit });
  }

  async #ssh(args: readonly string[], options: CommandOptions): Promise<CommandResult> {
    const sent = remoteScript(args, options.input);
    this.scripts.push(sent);
    const { script } = sent;
    this.before(script);
    if (script === releaseFactsScript(this.#plan)) {
      return ok(
        Object.entries(this.facts)
          .map(([name, value]) => `${name}=${value}\n`)
          .join(""),
      );
    }
    if (script === serverLoginsScript(this.#plan)) {
      return ok([...this.logins.map((line) => `login=${line}`), "read=yes", ""].join("\n"));
    }
    if (script === signedRecordScript(this.#plan.app.name)) {
      await this.onLook();
      const { signed } = this;
      if (signed === undefined) return ok("now=2026-10-11T12:00:00Z\n");
      return ok(
        [
          `now=${signed.now}`,
          "set=yes",
          ...signed.releases.map((line) => `try=${line}`),
          ...signed.refusals.map((line) => `refusal=${line}`),
          ...(signed.looked === undefined ? [] : [`looked=${signed.looked}`]),
          "",
        ].join("\n"),
      );
    }
    if (script === releaseVersionsScript(this.#plan)) {
      const running = /sha256-([0-9a-f]{64})$/.exec(this.facts.image ?? "")?.[1];
      return ok(
        [
          ...(this.files === undefined
            ? []
            : [`files=${this.files.commit}`, `script=${this.files.script}`]),
          ...(running === undefined ? [] : [`running=sha256:${running}`]),
          ...this.versions.map(
            ({ digit, commit = "-", subject = "", gone, kind = "release" }, at) =>
              `version=${versionId(digit)} ${1_800_000_000 - at * 60} ${kind} ${commit} ${gone === true ? "-" : "2027-01-02T03:04:05Z"} ${subject}`,
          ),
          "",
        ].join("\n"),
      );
    }
    const shown = /^git --git-dir=\S+ show '([0-9a-f]+:[^']+)'$/m.exec(script)?.[1];
    if (shown !== undefined) {
      if (this.root === undefined) return { exitCode: 128, stdout: "", stderr: "no repository" };
      return this.#real.run("git", ["show", shown], { cwd: this.root });
    }
    if (script.includes("<< 'OPSCREW_RELEASE'")) {
      const word = (file: string) =>
        new RegExp(`printf '%s\\\\n' (\\S+) > \\S+/run/${file}$`, "m").exec(script)?.[1] ?? "";
      Object.assign(this.facts, {
        runId: word("id"),
        runWhat: word("what"),
        runImage: "",
        runCommit: word("commit") === "-" ? "" : word("commit"),
        runBusy: "yes",
        runResult: "",
      });
      delete this.facts.runSeen;
      this.#running = this.facts.runCommit;
      const existing = /^IMAGE_ID=sha256:([0-9a-f]{64})$/m.exec(script)?.[1];
      this.#image =
        existing === undefined ? undefined : `localhost/opscrew/shop:sha256-${existing}`;
      if (this.#image !== undefined) this.facts.runImage = this.#image;
    } else if (script.includes("tail -c")) {
      for (const line of this.log) options.onLine?.(line, "stdout");
      if (this.drops > 0) {
        this.drops--;
        return { exitCode: 255, stdout: "", stderr: "client_loop: send disconnect: Broken pipe" };
      }
      if (this.facts.runResult === "" && this.facts.runBusy === "yes") {
        this.facts.runBusy = "";
        if (this.outcome !== "cut") this.facts.runResult = this.outcome;
        this.facts.runAt = "1800000100";
        if (this.outcome === "0" && this.starts) {
          this.facts.running = this.#running ?? this.facts.runCommit ?? "";
          this.facts.image =
            this.#image || this.facts.runImage || "localhost/opscrew/shop:sha256-new";
          const id = /:sha256-(.+)$/.exec(this.facts.image)?.[1];
          this.facts.started = `1800000100 ${this.facts.runWhat} sha256:${id}`;
        }
      }
    } else if (script.endsWith("/run/seen; fi")) this.facts.runSeen = "yes";
    return ok();
  }

  async #docker(args: string[], options: CommandOptions): Promise<CommandResult> {
    if (this.docker === "missing") throw new OpsCrewError("COMMAND_FAILED", "No such program.");
    this.dockerCalls.push({ args, env: options.env ?? {} });
    const [what, how] = args;
    if (what === "info") {
      if (this.docker !== "runs") return { exitCode: 1, stdout: "", stderr: "no daemon" };
      return ok(
        JSON.stringify({
          MemTotal: 8e9,
          OperatingSystem: "Linux",
          OSType: "linux",
          Architecture: this.architecture,
        }),
      );
    }
    if (what === "buildx" && how === "inspect") {
      return ok(`Name: default\nDriver: docker\n\nNodes:\nPlatforms: ${this.platforms}\n`);
    }
    if (what === "buildx" && how === "build") {
      await this.onBuild(args);
      for (const line of this.buildLog) options.onLine?.(line, "stderr");
    }
    if (what === "image" && how === "inspect") return ok(`${this.image[this.named.computer]}\n`);
    if (what === "save") {
      await writeFile(args[2] ?? "", savedImage(this.image.config, this.image.manifest));
    }
    return ok();
  }

  open(_command: string, args: readonly string[]) {
    this.scripts.push({ script: args.at(-1) ?? "", rest: "" });
    const chunks: Buffer[] = [];
    let ended: (end: { exitCode: number; stderr: string }) => void;
    const exit = new Promise<{ exitCode: number; stderr: string }>((resolve) => {
      ended = resolve;
    });
    const stream = new Duplex({
      read: () => {},
      write: (chunk: Buffer, _encoding, callback) => {
        chunks.push(chunk);
        callback();
      },
      final: (callback) => {
        this.loaded = gunzipSync(Buffer.concat(chunks));
        const { server } = this.named;
        const id = server === "config" || server === "manifest" ? this.image[server] : server;
        stream.push(`${id}\n`);
        stream.push(null);
        ended({ exitCode: 0, stderr: "" });
        callback();
      },
    });
    return { stream, exit, kill: () => {} };
  }
}

/** {@link releaseProject} with its server and Docker. */
export async function releaseWorld(
  o: Omit<Parameters<typeof releaseProject>[1] & object, "runner"> & { plan?: DeployPlan } = {},
) {
  const plan = o.plan ?? releasedPlan();
  const fakes = new ReleaseFakes(plan);
  const project = await releaseProject(plan, { ...o, runner: fakes });
  fakes.root = project.folder.root;
  return { ...project, plan, fakes, deps: { ...project.deps, streams: fakes } };
}

/** Builds on this computer. */
export const ON_COMPUTER: ReleaseOptions = { build: { place: "computer" } };
