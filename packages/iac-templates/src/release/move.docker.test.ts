// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * An app that leaves its pipeline, is released by its user, and gets a pipeline again (feature 123,
 * FR-12302), on a server of its own with a registry beside it. The pipeline's deploy is GitLab's own
 * job, run by the runner's user on that server, since its steps are whole scripts; the scripts it puts
 * on the server are every Git host's. The releases are `opscrew release`'s own runs, from a commit in
 * the server's repository:
 * - the pipeline deploys version 1, and leaves its own files in the app's folder;
 * - the move notes the pipeline's key and the commit that runs, and the server gets its repository;
 * - version 2 is released beside those files, and version 1 comes back by a rollback;
 * - version 3 is released, and the pipeline is back: its deploy of a version that doesn't start leaves
 *   the user's own version running, one whose job is cut off after the switch puts that version back,
 *   whose image no registry has, and its next one works;
 * - off the pipeline once more, nothing of the first period counts as what runs, and version 6 is
 *   released.
 * The database keeps its rows through it all. With release snapshots and without, and on both of
 * Docker's image stores.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1. It removes its containers with their volumes, and the images
 * it pulled.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { docker } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import type { RenderedFile } from "../types";
import { renderWorkflowFiles } from "../workflow";
import { withBuild } from "../workflow/__fixtures__/plans";
import { skipReason, write } from "../workflow/__fixtures__/sh";
import { dockerfile, releaseServer, removeReleaseServers, SERVERS } from "./__fixtures__/server";
import { releaseScriptPath } from "./index";
import { LOCAL_MARK, localImageBase } from "./local-image";
import { notePipelineKeyScript, serverLoginsScript } from "./pipeline-key";
import { RELEASE_REF } from "./repository";
import {
  noteDeployedScript,
  type ReleaseRun,
  releaseFactsScript,
  releaseFollowScript,
  releaseRepository,
  releaseRepositoryScript,
  releaseStartScript,
  releaseVersionsScript,
  VALUES_END,
} from "./run";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the move off a pipeline on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const REGISTRY_IMAGE =
  "registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
/** On the server itself, so Docker takes it without TLS. */
const REGISTRY = "127.0.0.1:5000";
const REPOSITORY = `${REGISTRY}/acme/shop`;
const KEY = `SHA256:${"k".repeat(43)}`;
const dirs: string[] = [];

/** How a script of the deploy user runs. */
interface DeployOptions {
  folder?: string;
  env?: Record<string, string>;
  shell?: "sh" | "bash";
}

/** The app's plan with its pipeline's runner on the server, or released by its user. */
function planWith(runner: "server" | "none", snapshots: boolean): DeployPlan {
  const base = withBuild(testPlan(), "generated-dockerfile", { language: "node", version: "22" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, build: { ...base.app.build, probe: "wget" } },
    deploy: { ...base.deploy, snapshots },
    cicd: {
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      registryHost: REGISTRY,
      branch: "main",
    },
    environment: { deploySource: { from: "main" }, runner, secrets: "server" },
  });
}

/** What a commit has of `plan`'s deployment files. */
const filesOf = (plan: DeployPlan): RenderedFile[] => {
  const ctx = testContext();
  return [
    renderCompose(plan),
    ...renderRuntimeFiles(plan),
    ...renderEdgeSite(plan, ctx),
    ...renderWorkflowFiles(plan, ctx),
  ];
};

/** The scripts of the deploy job in `plan`'s pipeline. */
function deployJob(plan: DeployPlan): { script: string; after: string } {
  const text = renderWorkflowFiles(plan, testContext())[0].content;
  const jobs = parseAllDocuments(text).at(-1)?.toJS() as Record<string, Record<string, string[]>>;
  const { script = [], after_script: after = [] } = jobs.deploy ?? {};
  return { script: script.join("\n"), after: after.join("\n") };
}

afterAll(() => {
  removeReleaseServers();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 120_000);

const CASES = SERVERS.flatMap(([version, image]) =>
  [true, false].map((snapshots) => ({ version, image, snapshots })),
);

describe.skipIf(reason !== undefined)("an app that leaves its pipeline and returns to one", () => {
  it.each(CASES)(
    "keeps working all the way (Docker $version, release snapshots: $snapshots)",
    { timeout: 1_500_000 },
    async ({ version, image, snapshots }) => {
      const piped = planWith("server", snapshots);
      const released = planWith("none", snapshots);
      const server = `opscrew-move-${version}-${snapshots ? "snap" : "plain"}-${RUN}`;
      const { root, app, password, provision } = await releaseServer(server, image, piped);
      root(`docker run -d --name registry -p ${REGISTRY}:5000 ${REGISTRY_IMAGE}`);
      root(
        `set -e; n=0; until wget -qO /dev/null http://${REGISTRY}/v2/; do n=$((n + 1)); [ "$n" -lt 60 ]; sleep 1; done`,
      );

      const said: string[] = [];
      let scripts = 0;
      /** Runs `script` as the deploy user, in `folder` and with `env`. */
      const asDeploy = (
        script: string,
        { folder = "/home/deploy", env = {}, shell = "sh" }: DeployOptions = {},
      ) => {
        const step = `/home/deploy/step-${++scripts}`;
        const vars = Object.entries({ HOME: "/home/deploy", ...env });
        const result = spawnSync(
          "docker",
          [
            ...["exec", "-i", "-u", "deploy", "-w", folder],
            ...vars.flatMap(([name, value]) => ["-e", `${name}=${value}`]),
            ...[server, "sh", "-c", `cat > ${step} && exec ${shell} ${step} < /dev/null`],
          ],
          { input: script, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        );
        const output = `${result.stdout}${result.stderr}`;
        said.push(output);
        return { status: result.status, stdout: result.stdout, output };
      };
      const done = (result: ReturnType<typeof asDeploy>) => {
        expect(result.status, result.output).toBe(0);
        return result.stdout;
      };
      const line = (output: string, name: string) =>
        new RegExp(`^${name}=(.*)$`, "m").exec(output)?.[1];

      for (const [folder, plan] of [
        ["pipeline", piped],
        ["release", released],
      ] as const) {
        const dir = mkdtempSync(join(tmpdir(), `opscrew-move-${RUN}-`));
        dirs.push(dir);
        for (const file of filesOf(plan)) write(join(dir, file.path), file.content);
        docker(["cp", "-q", dir, `${server}:/home/deploy/${folder}`]);
        root(`chown -R deploy:deploy /home/deploy/${folder}`);
      }

      const build = (name: string, tag: string, healthy = true) =>
        docker(["exec", "-i", "-u", "deploy", server, "docker", "build", "-q", "-t", tag, "-"], {
          input: dockerfile(name, healthy),
        });
      const idOf = (ref: string) => root(`docker image inspect --format '{{.Id}}' ${ref}`);

      // The pipeline: its build job's image in the registry alone, then its deploy job.
      const job = deployJob(piped);
      const pipeline = (name: string, { healthy = true, cutOff = false } = {}) => {
        const tag = `${REPOSITORY}:${name}`;
        build(name, tag, healthy);
        root(`docker push -q ${tag}`);
        const ref = root(`docker image inspect --format '{{index .RepoDigests 0}}' ${tag}`);
        expect(ref).toMatch(/@sha256:[0-9a-f]{64}$/);
        root(`docker image rm -f ${idOf(tag)} > /dev/null`);
        const options = {
          folder: "/home/deploy/pipeline",
          shell: "bash" as const,
          env: {
            CI_PROJECT_PATH: "acme/shop",
            CI_REGISTRY_USER: "ci",
            CI_JOB_TOKEN: "unused-by-this-registry",
            APP_IMAGE: ref,
          },
        };
        const deploy = asDeploy(job.script, options);
        const after = asDeploy(job.after, {
          ...options,
          env: {
            ...options.env,
            CI_JOB_STATUS: deploy.status === 0 && !cutOff ? "success" : "failed",
          },
        });
        return { ref, deploy, after };
      };

      // The user's releases: a commit in the server's repository, and the run that starts it.
      const scriptSha256 = root(
        `sha256sum /home/deploy/release/${releaseScriptPath(released)} | cut -d ' ' -f 1`,
      );
      const git = "git -c user.name=Test -c user.email=test@example.com -c init.defaultBranch=main";
      const commit = (name: string) =>
        done(
          asDeploy(
            `set -eu; ${git} init -q; echo ${name} > VERSION; git add -A; ${git} commit -qm "Version ${name}"; git rev-parse HEAD; git push -q ${releaseRepository(released)} +HEAD:${RELEASE_REF}`,
            { folder: "/home/deploy/release" },
          ),
        ).trim();
      const run = (id: string, of: Omit<ReleaseRun, "id" | "scriptSha256">) => {
        const values = Buffer.from(`${VALUES_END}\n`).toString("base64");
        const start = releaseStartScript(released, { id, scriptSha256, ...of });
        const script = Buffer.from(start).toString("base64");
        done(
          asDeploy(`echo ${script} | base64 -d > ~/start; echo ${values} | base64 -d | sh ~/start`),
        );
        const log = asDeploy(releaseFollowScript(released, id)).output;
        const facts = done(asDeploy(releaseFactsScript(released)));
        expect(line(facts, "runId")).toBe(id);
        expect(line(facts, "runResult"), log).toBe("0");
        return log;
      };
      const local = (id: string) =>
        `${localImageBase(released)}${LOCAL_MARK}${id.slice("sha256:".length)}`;
      const release = (name: string) => {
        const head = commit(name);
        build(name, `built:${name}`);
        const id = idOf(`built:${name}`);
        const log = run(`release${name}00`, { commit: head, image: { id } });
        return { id, head, log };
      };

      const query = (sql: string) =>
        app(
          `docker compose exec -T db sh -c 'psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "${sql}"'`,
        );
      /** The image `ref` runs, answers as `name`, and the database still has its rows. */
      const serves = (ref: string, name: string) => {
        const container = app("docker compose ps -q app");
        expect(container.split("\n")).toHaveLength(1);
        expect(root(`docker inspect --format '{{.Config.Image}}' ${container}`)).toBe(ref);
        expect(app("grep ^APP_IMAGE= .env")).toBe(`APP_IMAGE=${ref}`);
        expect(app("docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health")).toBe(
          name,
        );
        expect(query("SELECT count(*) FROM kept")).toBe("3");
      };
      const snapshotsThere = () => root(`ls /srv/apps/shop/.snapshots 2> /dev/null || true`);
      const hex = (id: string) => id.split("sha256:")[1] ?? "";

      // 1. The pipeline deploys version 1.
      const first = pipeline("v1");
      expect(first.deploy.status, first.deploy.output).toBe(0);
      query("CREATE TABLE kept AS SELECT generate_series(1, 3) AS n");
      serves(first.ref, "v1");
      const v1 = idOf(first.ref);
      // What no release may take the place of: a file, on every server a pipeline deployed to.
      expect(app("test -f .release && cat .release")).toContain(first.ref.split("@")[1]);

      // 2. The move, whose notes and repository go beside it.
      const before = "b".repeat(40);
      provision(released);
      done(asDeploy(noteDeployedScript(released, first.ref, before)));
      done(asDeploy(notePipelineKeyScript(released, KEY)));
      done(asDeploy(releaseRepositoryScript(released, "sha1")));
      expect(line(done(asDeploy(releaseFactsScript(released))), "running")).toBe(before);
      expect(line(done(asDeploy(serverLoginsScript(released))), "pipeline")).toBe(KEY);

      // 3. A release, and back to the version the pipeline deployed.
      const second = release("v2");
      serves(local(second.id), "v2");
      const versions = done(asDeploy(releaseVersionsScript(released)));
      expect(line(versions, "running")).toBe(second.id);
      expect(line(versions, "files")).toBe(second.head);
      expect(versions).toMatch(
        new RegExp(`^version=${second.id} \\d+ release ${second.head} `, "m"),
      );
      expect(versions).toMatch(new RegExp(`^version=${v1} \\d+ before ${before} `, "m"));
      expect(snapshotsThere().includes(hex(first.ref)), snapshotsThere()).toBe(snapshots);
      const back = run("rollbackv1", {
        commit: second.head,
        image: { id: v1 },
        start: { what: "rollback", commit: before },
      });
      expect(back).toContain("Starting the earlier version.");
      serves(local(v1), "v1");
      const third = release("v3");
      serves(local(third.id), "v3");

      // 4. A pipeline again. Its first deploy's version doesn't start, so the running one stays.
      provision(piped);
      const kept = snapshotsThere();
      const broken = pipeline("v4", { healthy: false });
      expect(broken.deploy.status, broken.deploy.output).not.toBe(0);
      expect(broken.after.output).toContain("the server still runs the version it had.");
      serves(local(third.id), "v3");
      // The next one's job ends after the switch: the version no registry has comes back.
      const cut = pipeline("v4b", { cutOff: true });
      expect(cut.deploy.status, cut.deploy.output).toBe(0);
      expect(cut.after.output).toContain(
        "The deploy failed; OpsCrew restored the previous version.",
      );
      serves(local(third.id), "v3");
      const fifth = pipeline("v5");
      expect(fifth.deploy.status, fifth.deploy.output).toBe(0);
      serves(fifth.ref, "v5");
      expect(app("test -f .release && cat .release")).toContain(fifth.ref.split("@")[1]);
      // It took no snapshot of the data under that version, as the text at the way back says.
      expect(snapshotsThere()).toBe(kept);

      // 5. Off the pipeline once more: what the first period ran isn't what runs now.
      provision(released);
      const now = done(asDeploy(releaseVersionsScript(released)));
      expect(line(now, "running")).toBe(idOf(fifth.ref));
      expect([line(now, "files"), line(now, "script")]).toEqual([undefined, undefined]);
      const sixth = release("v6");
      serves(local(sixth.id), "v6");
      expect(line(done(asDeploy(releaseVersionsScript(released))), "files")).toBe(sixth.head);

      for (const output of said) expect(output).not.toContain(password);
    },
  );
});
