// Feature 123: a release's build on this computer, and the image on its way (T12303, FR-12304, D3a).
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { buildTag, releaseBuild } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { ON_COMPUTER, releasedPlan, releaseWorld } from "../../testing";
import { withCommits } from "../commit";
import { releaseApp } from "../run";
import { buildOnComputer } from "./computer";
import { sendImage } from "./send";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

async function world(o: Parameters<typeof releaseWorld>[0] = {}) {
  const w = await releaseWorld(o);
  made.push(w.remove);
  const build = () => w.fakes.dockerCalls.find(({ args: [, how] }) => how === "build");
  return { ...w, build };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** What follows `flag` in `args`, each time. */
const after = (args: readonly string[], flag: string) =>
  args.filter((_arg, at) => args[at - 1] === flag);

describe("a release built on this computer (123)", () => {
  it("builds the commit's files for the server, sends the image and releases its id there", async () => {
    const w = await world({ files: { "src/a.js": "committed\n" } });
    await w.folder.write({ "src/a.js": "being edited\n", "src/secret.txt": "not committed\n" });
    let seen: unknown;
    let context = "";
    w.fakes.onBuild = async (args) => {
      context = args.at(-1) ?? "";
      seen = {
        a: await readFile(join(context, "src/a.js"), "utf8"),
        secret: existsSync(join(context, "src/secret.txt")),
        git: existsSync(join(context, ".git")),
        sealed: await readFile(after(args, "--file")[0] ?? "", "utf8"),
      };
    };
    await releaseApp(w.deps, ON_COMPUTER);
    expect(seen).toMatchObject({ a: "committed\n", secret: false, git: false });
    expect(context.startsWith(w.folder.root)).toBe(false);
    const args = w.build()?.args ?? [];
    expect(after(args, "--platform")).toEqual(["linux/amd64"]);
    expect(after(args, "--label")).toEqual([`dev.opscrew.commit=${w.first}`]);
    expect(args).toContain("--provenance=false");

    // The server's Docker names the image by the other of the archive's two ids.
    const { config, manifest } = w.fakes.image;
    expect(w.fakes.loaded?.includes(config.slice("sha256:".length))).toBe(true);
    const load = w.fakes.scripts.find(({ script }) => script.startsWith("docker load"));
    expect(load?.script).not.toContain("\n");
    expect(w.fakes.started[0]?.script).toContain(`IMAGE_ID=${manifest}`);
    expect(w.fakes.started[0]?.script).not.toContain("buildx build");
    expect(
      (w.deps.approvalHandler as { requests?: { details: string }[] }).requests?.[0]?.details,
    ).toContain("on this computer, and sent to the server over SSH (you asked for it)");
    // Nothing of it stays here.
    expect(existsSync(context)).toBe(false);
    const [tag = ""] = after(args, "--tag");
    expect(w.fakes.dockerCalls.at(-1)?.args).toEqual(["image", "rm", tag]);
    // The name is this run's own, on both sides, so two builds never take each other's image.
    expect(tag).toBe(buildTag(w.plan, w.fakes.facts.runId ?? ""));
    expect(load?.script).toContain(tag);
    await releaseApp(w.deps, ON_COMPUTER);
    expect(after(w.fakes.dockerCalls.at(-1)?.args ?? [], "rm")).not.toEqual([tag]);
  });

  it("keeps secret build values out of the arguments, the output and the approval", async () => {
    const base = releasedPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "VITE_API_URL", secret: false, source: "user" },
          { name: "DOCKER_HOST", secret: true, buildSecret: true, source: "user" },
        ],
      },
    });
    const secret = fakeSecret("gitlab-token");
    const w = await world({ plan, env: { VITE_API_URL: "https://api", DOCKER_HOST: secret } });
    w.fakes.buildLog = [`#7 0.1 The token is ${secret}.`];
    await releaseApp(w.deps, ON_COMPUTER);
    expect(w.deps.reporter.text()).toContain("#7 0.1 The token is ***.");
    const build = w.build();
    expect(after(build?.args ?? [], "--build-arg")).toEqual(["VITE_API_URL=https://api"]);
    expect(after(build?.args ?? [], "--secret")).toEqual([
      "id=DOCKER_HOST,env=OPSCREW_BUILD_SECRET_0",
    ]);
    expect(build?.env.OPSCREW_BUILD_SECRET_0).toBe(secret);
    const all = JSON.stringify([
      w.fakes.dockerCalls.map(({ args }) => args),
      w.fakes.scripts,
      w.deps.reporter.lines,
      w.deps.audit.entries,
      (w.deps.approvalHandler as unknown as { requests: unknown }).requests,
    ]);
    expect(all).not.toContain(secret);

    delete w.deps.env.DOCKER_HOST;
    const error = await failure(releaseApp(w.deps, ON_COMPUTER));
    expect(error.message).toContain("no value for DOCKER_HOST");
  });

  it("masks each line of a secret that a build prints, from the server's shortest length on", async () => {
    const w = await world();
    const [long, part] = [fakeSecret("generic-password"), "k3y!"];
    w.fakes.buildLog = [`#7 0.1 ${long}`, `#7 0.2 ${part} and ${long}.`, "#7 0.3 abc"];
    await withCommits(w.deps, (commits) =>
      buildOnComputer(
        w.deps,
        w.plan,
        commits,
        { id: "0123456789abcdef", commit: w.first },
        { public: {}, secret: { KEY: `first line\r\n${long}\nabc\n`, PIN: part } },
      ),
    );
    const said = w.deps.reporter.text();
    expect(said).toContain("#7 0.1 ***\n");
    expect(said).toContain("#7 0.2 *** and ***.");
    expect(said).toContain("#7 0.3 abc");
  });

  it("scans the image with the pinned scanner, and says it when it can't or the plan says no", async () => {
    const w = await world();
    await releaseApp(w.deps, ON_COMPUTER);
    const scan = w.fakes.dockerCalls.find(({ args }) => args[0] === "run")?.args ?? [];
    expect(scan.join(" ")).toMatch(
      /aquasec\/trivy:\S+@sha256:\w{64} image .*--severity HIGH,CRITICAL/,
    );
    expect(scan.join(" ")).not.toContain("docker.sock");

    const run = w.fakes.run.bind(w.fakes);
    w.fakes.run = async (command, args, options) =>
      command === "docker" && args[0] === "run"
        ? { exitCode: 1, stdout: "", stderr: "no database" }
        : run(command, args, options);
    await releaseApp(w.deps, ON_COMPUTER);
    expect(w.deps.reporter.text()).toContain("warn: The image scan (Trivy) could not run");

    const plan = releasedPlan();
    const off = await world({
      plan: { ...plan, security: { ...plan.security, imageScan: false } },
    });
    await releaseApp(off.deps, ON_COMPUTER);
    expect(off.deps.reporter.text()).toContain("warn: The image was not scanned");
  });

  it("refuses an image that arrived as another one", async () => {
    const w = await world();
    w.fakes.named.server = `sha256:${"f".repeat(64)}`;
    const error = await failure(releaseApp(w.deps, ON_COMPUTER));
    expect(error.message).toContain("another image than this computer built");
    expect(w.fakes.started).toEqual([]);
  });

  it("says that a cut connection left nothing, and what starts over", async () => {
    const w = await world();
    const streams = {
      open: () => {
        const stream = new Duplex({
          read: () => {},
          write: (_chunk, _encoding, callback) => callback(new Error("EPIPE")),
        });
        const exit = Promise.resolve({ exitCode: 255, stderr: "Connection reset by peer\n" });
        return { stream, exit, kill: () => {} };
      },
    };
    const error = await failure(releaseApp({ ...w.deps, streams }, ON_COMPUTER));
    expect(error.message).toContain(
      "did not arrive on the server in full (Connection reset by peer)",
    );
    expect(error.message).toContain("The running version was not touched");
    expect(error.hint).toContain("only the sending starts over");
    expect(w.fakes.started).toEqual([]);
  });

  it("stops for a server without room for the image", async () => {
    const w = await world();
    w.fakes.facts.disk = "2048";
    await releaseApp(w.deps, ON_COMPUTER);
    const plan = w.plan;
    await withCommits(w.deps, async (commits) => {
      const run = { id: "0123456789abcdef", commit: w.first };
      const image = await buildOnComputer(w.deps, plan, commits, run, {
        public: {},
        secret: {},
      });
      const server = { ssh: ["deploy@x"] };
      const big = { ...image, bytes: 3 * 1024 ** 3 };
      const error = await failure(sendImage(w.deps, server, plan, run.id, big, 7000));
      expect(error.message).toMatch(/3072 MB.*7168 MB.*7000 MB free/);
    });
  });

  it("refuses a Dockerfile that leads out of the commit, and links that Windows can't write", async () => {
    const w = await world();
    await w.folder.write({ "link.txt": "../outside" });
    const sha = await w.folder.git(["hash-object", "-w", "link.txt"]);
    await w.folder.git(["update-index", "--add", "--cacheinfo", `120000,${sha},Dockerfile`]);
    await w.folder.git(["commit", "-q", "-m", "A link"]);
    const commit = await w.folder.git(["rev-parse", "HEAD"]);
    await withCommits(w.deps, async (commits) => {
      const inputs = { public: {}, secret: {} };
      const run = { id: "0123456789abcdef", commit };
      const build = (platform: NodeJS.Platform) =>
        failure(buildOnComputer(w.deps, w.plan, commits, run, inputs, { platform }));
      expect((await build("win32")).hint).toContain("--build server");
      if (process.platform !== "win32") {
        expect((await build("linux")).message).toContain("a link out of the repository");
      }
    });
    expect(w.fakes.dockerCalls.some(({ args: [, how] }) => how === "build")).toBe(false);
  });
});

/** An app with a cron job, whose image needs the program that runs it. */
function sealedPlan() {
  const plan = releasedPlan();
  const cron = [{ name: "tidy", schedule: "0 3 * * *", command: "node tidy.js", enabled: true }];
  return DeployPlanSchema.parse({ ...plan, processes: { ...plan.processes, cron } });
}

describe("the end of the Dockerfile (123)", () => {
  it("is what a pipeline's build adds, for a plan that needs it", async () => {
    const w = await world({ plan: sealedPlan() });
    const { seal } = releaseBuild(w.plan, w.first);
    expect(seal.length).toBeGreaterThan(0);
    let dockerfile = "";
    w.fakes.onBuild = async (args) => {
      dockerfile = await readFile(after(args, "--file")[0] ?? "", "utf8");
    };
    await releaseApp(w.deps, ON_COMPUTER);
    expect(dockerfile).toBe(`FROM busybox\n\n${seal.join("\n")}\n`);
  });
});
