// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
// Feature 127, T12706: build secrets (`buildSecret: true`) from the repository's encrypted file, in
// the builds that run on the environment's own runner machine (FR-12710, FR-12711, D9).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CICD_HOSTS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { ACTIONS } from "../pins";
import { renderEncryptedReader } from "../runtime/encrypted-reader";
import { DOCKER_READER, FILE, GPG, seal, secret } from "./__fixtures__/encrypted";
import { withBuild } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { RAILPACK_NAME_ONLY } from "./build";
import {
  decryptEncryptedEnvLines,
  encryptedReaderPath,
  fileBuildSecrets,
  readsFromEncryptedFile,
  runnerSopsDir,
} from "./encrypted-env";
import { DEPLOY_SECRETS, renderWorkflowFiles } from "./index";
import { MAX_RUN_LENGTH } from "./long-runs";

type Provider = DeployPlan["cicd"]["provider"];
const FORGES = ["github-actions", "forgejo-actions", "gitea-actions"] as const;
const mark = (name: string, more: object = {}) => ({
  name,
  secret: true,
  source: "user",
  buildSecret: true,
  ...more,
});

interface Setup {
  builder?: "own-dockerfile" | "railpack";
  runner?: "host" | "server";
  build?: "github" | "runner";
  file?: string | undefined;
  env?: object[];
}

/** A plan whose image a runner machine builds, with `NPM_TOKEN` marked as a build secret. */
function buildPlan(provider: Provider = "github-actions", o: Setup = {}): DeployPlan {
  const base = withBuild(testPlan(), o.builder ?? "own-dockerfile", {
    language: "node",
    version: "22",
  });
  const { registry, workflowPath } = CICD_HOSTS[provider];
  const runner = o.runner ?? "host";
  const build = o.build ?? (runner === "host" ? "runner" : undefined);
  const file = "file" in o ? o.file : FILE;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, env: [...base.app.env, ...(o.env ?? [mark("NPM_TOKEN")])] },
    cicd: { ...base.cicd, provider, registry, workflowPath: workflowPath([]) },
    environment: {
      ...base.environment,
      runner,
      ...(runner === "host" ? { runnerHost: { name: "builder", arch: "amd64" } } : {}),
      ...(build === undefined ? {} : { build }),
      ...(file === undefined ? {} : { encryptedEnvFile: file }),
    },
  });
}

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
}
const buildSteps = (plan: DeployPlan): Step[] =>
  (
    parse(renderWorkflowFiles(plan, testContext())[0].content) as {
      jobs: { build: { steps: Step[] } };
    }
  ).jobs.build.steps;
const jobsOf = (content: string) =>
  parseAllDocuments(content).at(-1)?.toJS() as Record<string, { script: string[] } | undefined>;
const buildPush = ACTIONS.buildPush.split(" #")[0];

describe("which builds take a secret from the encrypted file (FR-12710)", () => {
  const names = (plan: DeployPlan) => fileBuildSecrets(plan).map(({ name }) => name);

  it("takes those marked, where the runner machine builds the image", () => {
    for (const host of FORGES) {
      expect(names(buildPlan(host))).toEqual(["NPM_TOKEN"]);
      // The Git host's own machines never get the key.
      expect(names(buildPlan(host, { build: "github" }))).toEqual([]);
      expect(names(buildPlan(host, { runner: "server" }))).toEqual([]);
      expect(names(buildPlan(host, { file: undefined }))).toEqual([]);
    }
    // On GitLab a runner machine always builds.
    expect(names(buildPlan("gitlab-ci", { build: "github" }))).toEqual(["NPM_TOKEN"]);
    expect(names(buildPlan("gitlab-ci", { runner: "server" }))).toEqual([]);
  });

  it("says which values are the file's, for provision and the values commands", () => {
    const own = buildPlan();
    const hosted = buildPlan("github-actions", { build: "github" });
    expect(readsFromEncryptedFile(own, mark("NPM_TOKEN"))).toBe(true);
    expect(readsFromEncryptedFile(hosted, mark("NPM_TOKEN"))).toBe(false);
    for (const plan of [own, hosted]) {
      expect(readsFromEncryptedFile(plan, { name: "API_TOKEN" })).toBe(true);
      expect(readsFromEncryptedFile(plan, { name: "NEXT_PUBLIC_URL" })).toBe(false);
    }
  });
});

describe("the pipelines of such a build", () => {
  it.each(FORGES)("%s opens the file and builds in one step, which keeps nothing", (host) => {
    for (const builder of ["own-dockerfile", "railpack"] as const) {
      const plan = buildPlan(host, { builder });
      const steps = buildSteps(plan);
      const step = steps.find(({ run }) => run?.includes("docker buildx build"));
      expect(step?.id).toBe(builder === "railpack" ? "railpack" : "push");
      const script = step?.run ?? "";
      expect(script).toContain(`_opscrew_enc_file='${FILE}'`);
      expect(script).toContain(runnerSopsDir(plan.app.name));
      expect(script.length).toBeLessThan(MAX_RUN_LENGTH);
      expect(script).not.toContain("${{");
      // Only the seal is still the action's, which gets no secret at all.
      const actions = steps.filter(({ uses }) => uses?.startsWith(buildPush ?? "-"));
      expect(actions).toHaveLength(builder === "railpack" ? 1 : 0);
      expect(JSON.stringify(actions)).not.toContain("secrets");
      // Nothing but this step has the value, so no output and no variable of the job's.
      for (const other of steps.filter((one) => one !== step)) {
        expect(JSON.stringify(other)).not.toContain("_opscrew_enc_file");
      }
      // The registry may be open to more people than the repository.
      expect(script).toContain("type=local,dest=$cache.new,mode=max");
      expect(script).not.toMatch(/type=(?:registry|gha|inline)/);
    }
  });

  it("names each secret to Railpack, those of the file too", () => {
    const steps = buildSteps(buildPlan("github-actions", { builder: "railpack" }));
    const script = steps.find(({ id }) => id === "prepare")?.run ?? "";
    expect(script).toContain(`--env NPM_TOKEN=${RAILPACK_NAME_ONLY}`);
    expect(script).toContain(`--env "\${line%%=*}=${RAILPACK_NAME_ONLY}"`);
    // The step that opens the file says when it lacks one.
    expect(script).not.toContain("::warning::$name");
  });

  it("gives the finished image the provenance and the SBOM it has without the file", () => {
    const script = buildSteps(buildPlan()).find(({ id }) => id === "push")?.run;
    expect(script).toContain('--provenance "mode=max,builder-id=$GITHUB_SERVER_URL/');
    expect(script).toContain("--sbom=true");
  });

  it("starts a build when the file changes, also outside the build's folder", () => {
    const plan = buildPlan();
    const inFolder = { ...plan, app: { ...plan.app, buildContext: "web" } };
    for (const one of [plan, inFolder]) {
      const { content } = renderWorkflowFiles(one, testContext())[0];
      expect(content).toContain("i+ ^[.]env[.]production$");
    }
    const hosted = buildPlan("github-actions", { build: "github" });
    expect(renderWorkflowFiles(hosted, testContext())[0].content).not.toContain(
      "i+ ^[.]env[.]production$",
    );
  });

  it("changes nothing in a build that takes none (SC-12706)", () => {
    for (const plan of [
      buildPlan("github-actions", { file: undefined }),
      buildPlan("github-actions", { env: [] }),
      buildPlan("github-actions", { build: "github" }),
    ]) {
      const steps = buildSteps(plan);
      expect(steps.find(({ id }) => id === "push")?.uses).toContain(buildPush);
      expect(JSON.stringify(steps)).not.toMatch(/_opscrew_|BUILDKIT_SANDBOX|opscrew-build/);
    }
    for (const plan of [
      buildPlan("gitlab-ci", { file: undefined }),
      buildPlan("gitlab-ci", { env: [] }),
    ]) {
      const { content } = renderWorkflowFiles(plan, testContext())[0];
      expect(content).not.toMatch(/_opscrew_pick|BUILDKIT_SANDBOX/);
    }
  });
});

const posix = (path: string) => path.replaceAll("\\", "/");

/** Docker that starts the reader, and for a build notes its arguments and the secrets it gets. */
const DOCKER = [
  "#!/bin/sh",
  'case "$1" in',
  "  buildx | build) ;;",
  "  run)",
  ...DOCKER_READER.split("\n").slice(1),
  "    ;;",
  "  *) exit 0 ;;",
  "esac",
  'printf "%s\\n" "$@" > "$WORK/args"',
  'for word in "$@"; do',
  '  case "$word" in',
  '    id=*,env=*) name=${word%%,env=*}; printf \'%s=%s\\n\' "${name#id=}" "$(printenv "${word#*,env=}")" >> "$WORK/given" ;;',
  '    id=*,src=*) name=${word%%,src=*}; printf \'%s=%s\\n\' "${name#id=}" "$(cat "${word#*,src=}")" >> "$WORK/given" ;;',
  '    */opscrew-build.json) echo "{ \\"containerimage.digest\\": \\"sha256:$DIGEST\\" }" > "$word" ;;',
  "  esac",
  "done",
].join("\n");

describe.skipIf(!shWorks())("the build's script (T12706)", () => {
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  /** A runner machine with a checkout of `plan`'s repository, and the build step there. */
  function machine(plan: DeployPlan) {
    const work = mkdtempSync(join(tmpdir(), "opscrew-enc-build-"));
    folders.push(work);
    const repo = join(work, "repo");
    const sops = join(work, "sops");
    for (const folder of [sops, join(work, "tmp"), join(work, "home")]) {
      mkdirSync(folder, { recursive: true });
    }
    write(join(repo, encryptedReaderPath(plan)), renderEncryptedReader());
    fakeBin(work, { docker: DOCKER, gpg: GPG, gpgconf: "#!/bin/sh\nexit 0" });
    const files = renderWorkflowFiles(plan, testContext());
    const text =
      plan.cicd.provider === "gitlab-ci"
        ? // The lines of the job before it log in to the registry.
          `agent_logout() { :; }\n${jobsOf(files[0].content).build?.script.find((line) =>
            line.includes("docker build "),
          )}`
        : (buildSteps(plan).find(({ run }) => run?.includes("docker buildx build"))?.run ?? "");
    const script = [
      "set -eu",
      `cd '${posix(repo)}'`,
      text.replaceAll(runnerSopsDir(plan.app.name), posix(sops)),
    ];
    const build = (env: Record<string, string> = {}) => {
      for (const file of ["args", "given"]) rmSync(join(work, file), { force: true });
      const { status, output } = runSh(
        script,
        [],
        {
          WORK: work,
          HOME: posix(join(work, "home")),
          RUNNER_TEMP: posix(join(work, "tmp")),
          RUNNER_TOOL_CACHE: posix(join(work, "tools")),
          GITHUB_OUTPUT: posix(join(work, "output")),
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_REPOSITORY: "acme/shop",
          GITHUB_RUN_ID: "7",
          TAG: "ghcr.io/acme/shop:1",
          IMAGE: "ghcr.io/acme/shop:1",
          DIGEST: "a".repeat(64),
          APP_IMAGE_BASE: "registry.example.com/acme/shop",
          CI_COMMIT_SHA: "b".repeat(40),
          ...env,
        },
        "bash",
      );
      const read = (file: string) =>
        existsSync(join(work, file)) ? readFileSync(join(work, file), "utf8").split("\n") : [];
      return {
        status,
        args: read("args"),
        given: read("given").filter(Boolean).sort(),
        log: output
          .split(/\r?\n/)
          .filter((line) => !line.startsWith("::add-mask::"))
          .join("\n"),
      };
    };
    return { work, repo, sops, build };
  }
  const blobId = (content: Buffer) =>
    createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

  it.each(["github-actions", "gitlab-ci"] as const)(
    "%s's build gets the marked values alone, and the file's id as its cache key",
    async (host) => {
      const stored = host === "gitlab-ci" ? DEPLOY_SECRETS.buildSecrets : "BUILD_SECRETS";
      const plan = buildPlan(host, { env: [mark("NPM_TOKEN"), mark("OTHER_TOKEN")] });
      const { repo, sops, work, build } = machine(plan);
      const [token, app, other] = [secret("npm"), secret("app"), secret("other")];
      const sealed = await seal("age", `NPM_TOKEN="${token}"\nAPI_TOKEN=${app}\n`);
      write(join(repo, FILE), sealed.content);
      sealed.addKey(sops, work);

      const done = build({ [stored]: `OTHER_TOKEN=${other}\n` });
      expect(done.status, done.log).toBe(0);
      expect(done.given).toEqual([`NPM_TOKEN=${token}`, `OTHER_TOKEN=${other}`]);
      expect(done.args).toContain(
        `BUILDKIT_SANDBOX_HOSTNAME=opscrew-${blobId(sealed.content).slice(0, 40)}`,
      );
      // Neither the arguments, which others on the machine can list, nor the log have a value.
      for (const value of [token, app, other]) {
        expect(done.args.join("\n")).not.toContain(value);
        expect(done.log).not.toContain(value);
      }
      if (host === "github-actions") {
        expect(readFileSync(join(work, "output"), "utf8")).toBe(
          `digest=sha256:${"a".repeat(64)}\n`,
        );
      }
    },
    60_000,
  );

  it("stops when a value is in both places, and when it is in neither", async () => {
    const { repo, sops, work, build } = machine(buildPlan());
    const token = secret("npm");
    const both = await seal("age", `NPM_TOKEN=${token}\n`);
    write(join(repo, FILE), both.content);
    both.addKey(sops, work);
    const twice = build({ BUILD_SECRETS: `NPM_TOKEN=${secret("old")}\n` });
    expect(twice.status).not.toBe(0);
    expect(twice.log).toContain(
      `Both ${FILE} and the Git host's secrets have a value for NPM_TOKEN`,
    );
    expect(twice.log).toContain("opscrew values unset NPM_TOKEN");
    expect(twice.args).toEqual([]);

    const none = await seal("age", `API_TOKEN=${token}\n`);
    write(join(repo, FILE), none.content);
    none.addKey(sops, work);
    const missing = build();
    expect(missing.status).not.toBe(0);
    expect(missing.log).toContain(`The build needs NPM_TOKEN`);
    expect(missing.args).toEqual([]);
    // The Git host has it, as before the file did.
    const kept = build({ BUILD_SECRETS: `NPM_TOKEN=${token}\n` });
    expect(kept.status, kept.log).toBe(0);
    expect(kept.given).toEqual([`NPM_TOKEN=${token}`]);
    expect(kept.args.join("\n")).not.toContain("BUILDKIT_SANDBOX_HOSTNAME");
  }, 60_000);

  it("builds without one the app can do without", async () => {
    for (const builder of ["own-dockerfile", "railpack"] as const) {
      const plan = buildPlan("github-actions", {
        builder,
        env: [mark("NPM_TOKEN"), mark("EXTRA_TOKEN", { optional: true })],
      });
      const { repo, sops, work, build } = machine(plan);
      const token = secret("npm");
      const sealed = await seal("dotenvx", `NPM_TOKEN=${token}\n`);
      write(join(repo, FILE), sealed.content);
      sealed.addKey(sops, work);
      const done = build({ VALUES_HASH: "f00" });
      expect(done.status, done.log).toBe(0);
      const given = done.given.filter((line) => !line.startsWith("RAILPACK_"));
      if (builder === "railpack") {
        // Railpack's plan has every name from the start, so each has to be there.
        expect(given).toEqual(["EXTRA_TOKEN=", `NPM_TOKEN=${token}`]);
        expect(done.args).toContain(`secrets-hash=f00${blobId(sealed.content)}`);
      } else expect(given).toEqual([`NPM_TOKEN=${token}`]);
    }
  }, 60_000);

  it("keeps the value from the running app, which gets the others", async () => {
    const plan = buildPlan();
    const { repo, sops, work } = machine(plan);
    const [token, app] = [secret("npm"), secret("app")];
    const sealed = await seal("age", `NPM_TOKEN=${token}\nAPI_TOKEN=${app}\n`);
    write(join(repo, FILE), sealed.content);
    sealed.addKey(sops, work);
    const { status, output } = runSh(
      [
        "set -euo pipefail",
        `cd '${posix(repo)}'`,
        ...decryptEncryptedEnvLines(plan, {
          baseVar: DEPLOY_SECRETS.appEnv,
          rollback: { kind: "none" },
          sopsDir: posix(sops),
        }),
        `printf '%s\\n' "$${DEPLOY_SECRETS.appEnv}" > ../app.env`,
      ],
      [],
      { WORK: work, [DEPLOY_SECRETS.appEnv]: "DATABASE_URL=postgres://db" },
      "bash",
    );
    expect(status, output).toBe(0);
    const text = readFileSync(join(work, "app.env"), "utf8");
    expect(text).toContain(`API_TOKEN=${app}`);
    expect(text).not.toContain("NPM_TOKEN");
    expect(text).not.toContain(token);
  }, 60_000);
});
