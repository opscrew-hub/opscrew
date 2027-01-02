import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderCompose, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import { renderWorkflowFiles } from "../workflow";
import { fakeBin, runSh, shWorks, write } from "../workflow/__fixtures__/sh";
import { PREVIOUS_RELEASE_RECORD, RELEASE_RECORD } from "../workflow/switch";
import { RELEASE_BUSY_CODE, RELEASE_LOCK, releaseScriptPath, renderReleaseScript } from "./index";
import {
  LOCAL_IMAGE_FUNCTION,
  localImageBase,
  RELEASE_HOME,
  versionedImage,
  versionHex,
  versionMark,
} from "./local-image";

const ID = "a".repeat(64);

/** `plan`, released by its user, or by its pipeline on the server with `runner`. */
function released(plan: DeployPlan, runner: "none" | "server" = "none", name?: string) {
  return DeployPlanSchema.parse({
    ...plan,
    ...(name === undefined ? {} : { app: { ...plan.app, name: `${plan.app.name}-${name}` } }),
    environment: {
      ...(name === undefined ? {} : { name }),
      deploySource: { from: "main" },
      runner,
      secrets: "server",
    },
  });
}

const web = testPlan({ domain: "shop.example.com" });
const ctx = { ...testContext(), originTls: { hostnames: ["shop.example.com"] } };
const scriptOf = (plan: DeployPlan) => renderReleaseScript(plan, ctx).content;

describe("release.sh", () => {
  it("takes the place of every pipeline file, in the environment's own folder", () => {
    for (const [plan, dir] of [
      [released(web), "opscrew/runtime"],
      [released(web, "none", "staging"), "opscrew/environments/staging/runtime"],
    ] as const) {
      expect(runtimeDir(plan)).toBe(dir);
      const files = renderWorkflowFiles(plan, ctx);
      expect(files.map((file) => file.path)).toEqual([`${dir}/release.sh`]);
      expect(files[0]?.kind).toBe("runtime");
    }
  });

  it("runs the lines of a pipeline's deploy job on the server, but for the image's own", () => {
    const script = new Set(scriptOf(released(web)).split("\n"));
    const onServer = DeployPlanSchema.parse({
      ...released(web, "server"),
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
    });
    const pipeline = parseAllDocuments(renderWorkflowFiles(onServer, ctx)[0]?.content ?? "")
      .at(-1)
      ?.toJS();
    const lines = [...pipeline.deploy.script, ...pipeline.deploy.after_script]
      .join("\n")
      .split("\n") as string[];
    expect(lines.length).toBeGreaterThan(700);
    const missing = lines.filter((line) => !script.has(line));
    expect(missing).toMatchSnapshot();
  });

  it("asks no registry and no Git host for anything", () => {
    const script = scriptOf(released(web));
    expect(script).not.toMatch(/docker log(in|out)/);
    expect(script).not.toContain("REGISTRY_HOST");
    expect(script).not.toMatch(/GITHUB_|CI_JOB|CI_PIPELINE/);
    expect(script).not.toMatch(/\bssh \$SSH_OPTS|deploy@/);
    expect(script).not.toMatch(/image_digest|@sha256:\$/);
    expect(script).toContain("APP_IMAGE_BASE=localhost/opscrew/shop");
  });

  it("keeps its files under names no pipeline's deploy uses in the app's folder (finding 23)", () => {
    const names = [RELEASE_HOME, RELEASE_LOCK];
    expect(names).not.toContain(RELEASE_RECORD);
    expect(names).not.toContain(PREVIOUS_RELEASE_RECORD);
    // The record that deploys and releases alike write there, as a file.
    expect(scriptOf(released(web))).toContain(`mv -f ${RELEASE_RECORD}.new ${RELEASE_RECORD}`);
    for (const plan of [web, released(web, "server")]) {
      const files = [...renderWorkflowFiles(plan, ctx), ...renderRuntimeFiles(plan)];
      const using = files.filter(({ content }) => names.some((name) => content.includes(name)));
      expect(using.map(({ path }) => path)).toEqual([]);
    }
  });

  it("keeps Compose from asking a registry for the app's image", () => {
    const own = renderCompose(released(web)).content;
    expect(own).toContain("pull_policy: missing");
    expect(renderCompose(released(web, "server")).content).not.toContain("pull_policy: missing");
    expect(own).not.toContain("pipeline");
  });

  it("checks a site with DNS alone at the server's own proxy, and skips it without a domain", () => {
    expect(scriptOf(released(web))).toContain("https://shop.example.com/api/health");
    const direct = released({ ...web, dns: { ...web.dns, proxied: false } } as DeployPlan);
    expect(scriptOf(direct)).toContain("--resolve shop.example.com:443:127.0.0.1");
    expect(scriptOf(released(testPlan()))).not.toContain("command -v curl");
  });
});

describe("the version of an image", () => {
  it("is read as it always was for a plan with a pipeline", () => {
    const plan = released(web, "server");
    expect(versionedImage(plan)).toBe("*@sha256:*");
    expect(versionHex(plan, "1")).toBe(`\${1##*@sha256:}`);
    expect(versionMark(plan)).toBe("@sha256:");
  });
});

describe.skipIf(!shWorks())("release.sh in a shell", () => {
  let work: string;
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-release-")).replaceAll("\\", "/");
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it("reads a local image's version and a registry's alike", () => {
    const plan = released(web);
    for (const image of [
      `${localImageBase(plan)}:sha256-${ID}`,
      `ghcr.io/acme/shop@sha256:${ID}`,
    ]) {
      const said = runSh(
        [
          `case "$1" in ${versionedImage(plan)}) echo "${versionHex(plan, "1")}" ;; esac`,
          `echo "$1" | sed 's/^.*${versionMark(plan)}//'`,
        ],
        [image],
        { WORK: work },
      );
      expect(said.stdout.split("\n")).toEqual([ID, ID]);
    }
  });

  it("takes only the local image that carries its own id", () => {
    fakeBin(work, { docker: '#!/bin/sh\necho "$ANSWER"' });
    const base = "localhost/opscrew/shop";
    const ask = (image: string, answer = `sha256:${ID}`) =>
      runSh(
        [
          'refuse_value() { echo "refused $1"; exit 1; }',
          LOCAL_IMAGE_FUNCTION,
          'image_local APP_IMAGE "$1" "$2"; echo taken',
        ],
        [image, base],
        { WORK: work, ANSWER: answer },
      ).stdout;
    expect(ask(`${base}:sha256-${ID}`)).toBe("taken");
    expect(ask(`${base}:sha256-${ID}`, `sha256:${"b".repeat(64)}`)).toBe("refused APP_IMAGE");
    expect(ask(`${base}:sha256-${ID}`, "")).toBe("refused APP_IMAGE");
    for (const image of [
      "",
      base,
      `${base}:latest`,
      `${base}:sha256-${ID.slice(1)}`,
      `${base}:sha256-${ID};id`,
      `localhost/opscrew/other:sha256-${ID}`,
      `ghcr.io/acme/shop@sha256:${ID}`,
    ])
      expect(ask(image), image).toBe("refused APP_IMAGE");
  });

  it("refuses what it can't release before it changes anything", () => {
    const plan = released(web);
    const srv = `${work}/srv/apps`;
    const script = scriptOf(plan).replaceAll("/srv/apps", srv);
    write(`${work}/repo/${releaseScriptPath(plan)}`, script);
    const run = (args: string[], fakes: Record<string, string> = {}) => {
      fakeBin(work, {
        id: "#!/bin/sh\necho deploy",
        flock: "#!/bin/sh\nexit 0",
        docker: `#!/bin/sh\necho "$*" >> "${work}/docker.log"\nexit 1`,
        ...fakes,
      });
      const said = runSh([`sh "$WORK/repo/${releaseScriptPath(plan)}" "$@"`], args, { WORK: work });
      expect(said.status, said.output).not.toBe(0);
      return said;
    };
    expect(run([]).output).toContain("Usage: sh opscrew/runtime/release.sh");
    expect(run(["build", `sha256:${ID}`]).output).toContain("Usage:");
    for (const version of ["", ID, "sha256:abc", `sha256:${ID}$(id)`, `sha256:${"A".repeat(64)}`])
      expect(run(["deploy", version]).output, version).toContain(
        "The version is not an image's id",
      );
    const deploy = ["deploy", `sha256:${ID}`];
    expect(run(deploy, { id: "#!/bin/sh\necho root" }).output).toContain("runs as the user deploy");
    expect(run(deploy).output).toContain("compose.yaml is missing");
    for (const file of renderRuntimeFiles(plan)) write(`${work}/repo/${file.path}`, file.content);
    write(`${work}/repo/opscrew/runtime/compose.yaml`, renderCompose(plan).content);
    expect(run(deploy).output).toContain("This server is not set up for shop.");
    mkdirSync(`${srv}/shop`, { recursive: true });
    const busy = run(deploy, { flock: "#!/bin/sh\nexit 1" });
    expect(busy.output).toContain("Another release of shop is running on the server");
    expect(busy.status).toBe(RELEASE_BUSY_CODE);
    expect(run(deploy).output).toContain("doesn't have this version's image");
    // Docker was asked about the image, and for nothing else.
    expect(readFileSync(`${work}/docker.log`, "utf8").trim()).toBe(`image inspect sha256:${ID}`);
  });
});
