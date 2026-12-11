import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inEnvironment, ofApp, serverPlan } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { readRunningCommit } from "./running-commit";

/**
 * `docker buildx imagetools inspect <image> --format '{{json .Provenance}}'`, recorded with buildx
 * v0.39.0 and BuildKit v0.35.1 from images built with OpsCrew's final build options (provenance
 * mode=max, an SBOM) in a repository whose `origin` is `https://github.com/example/app`:
 * `sealed.json` is a seal build (the checkout as the context, the Dockerfile outside it), as the
 * Railpack, Buildpacks and sealed Dockerfile builds end; `unsealed.json` a Dockerfile build from
 * the sub-folder `apps/web` without the seal (recorded on Windows, so its folders read `apps\\web`).
 * Both name the commit below.
 */
const fixture = (name: string) =>
  readFileSync(new URL(`./__fixtures__/provenance/${name}.json`, import.meta.url), "utf8");
const SEALED = fixture("sealed");
const UNSEALED = fixture("unsealed");
const COMMIT = "0cc57aaf1001c4c682ed928e38dc3be9571de8b6";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const REVISION = `"revision": "${COMMIT}"`;

/** The step's `run: |` body, as the runner gets it. */
function script(step: readonly string[]): string[] {
  return step.slice(step.indexOf("  run: |") + 1).map((line) => line.replace(/^ {4}/, ""));
}

/**
 * The fake `docker`: logs its arguments to $WORK/docker.log, prints $WORK/inspect.out and exits
 * with $WORK/inspect.status (each written per test).
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'printf \'%s\\n\' "$*" >> "$WORK/docker.log"',
  'cat "$WORK/inspect.out"',
  'exit "$(cat "$WORK/inspect.status")"',
].join("\n");

describe("readRunningCommit", () => {
  it("renders one step that reads the environment's label of the app's image", () => {
    const step = readRunningCommit(serverPlan()).join("\n");
    expect(step).toContain("- id: running");
    expect(step).toContain('name="ghcr.io/$(printf');
    expect(step).toContain(
      `docker buildx imagetools inspect "$name:opscrew-prod" --format '{{.Manifest.Digest}}{{"\\n"}}{{json .Provenance}}'`,
    );
    const staging = readRunningCommit(
      ofApp(inEnvironment(serverPlan(), { name: "staging" }), "api"),
    );
    expect(staging.join("\n")).toContain('/api"\n');
    expect(staging.join("\n")).toContain('"$name:opscrew-staging"');
  });
});

describe.skipIf(!shWorks())("the running commit step", { timeout: 60_000 }, () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-running-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /** Runs the step for `plan` with docker answering `out` and `status`. */
  function read(out: string, status = 0, plan = serverPlan()) {
    write(`${work}/inspect.out`, out);
    write(`${work}/inspect.status`, String(status));
    write(`${work}/output`, "");
    const result = runSh(script(readRunningCommit(plan)), [], {
      WORK: work,
      GITHUB_OUTPUT: `${work}/output`,
      GITHUB_REPOSITORY: "Example/App",
    });
    return {
      ...result,
      outputs: readFileSync(`${work}/output`, "utf8"),
      calls: readFileSync(`${work}/docker.log`, "utf8"),
    };
  }

  /** The step printed nothing and gave no output, so the `changes` job deploys. */
  function expectUnknown(result: ReturnType<typeof read>) {
    expect(result.status).toBe(0);
    expect(result.output).toBe("");
    expect(result.outputs).toBe("");
  }

  it("outputs the commit and the digest from a seal build's provenance", () => {
    const result = read(`${DIGEST}\n${SEALED}`);
    expect(result.status).toBe(0);
    expect(result.outputs).toBe(`commit=${COMMIT}\ndigest=ghcr.io/example/app@${DIGEST}\n`);
    expect(result.stdout).toBe(
      `The running image ghcr.io/example/app@${DIGEST} was built from ${COMMIT}.`,
    );
    expect(result.calls).toContain("buildx imagetools inspect ghcr.io/example/app:opscrew-prod");
  });

  it("outputs them from a build without the seal, in a further app's named environment", () => {
    const plan = ofApp(inEnvironment(serverPlan(), { name: "staging" }), "api");
    const result = read(`${DIGEST}\n${UNSEALED}`, 0, plan);
    expect(result.outputs).toBe(`commit=${COMMIT}\ndigest=ghcr.io/example/app/api@${DIGEST}\n`);
    expect(result.calls).toContain("ghcr.io/example/app/api:opscrew-staging");
  });

  it("reads the same provenance written on one line", () => {
    const compact = JSON.stringify(JSON.parse(SEALED));
    expect(read(`${DIGEST}\n${compact}`).outputs).toContain(`commit=${COMMIT}\n`);
  });

  it("prints nothing without the label (a first deploy)", () => {
    expectUnknown(read("ERROR: ghcr.io/example/app:opscrew-prod: not found\n", 1));
  });

  it("prints nothing for an image without provenance", () => {
    expectUnknown(read(`${DIGEST}\n{}`));
  });

  it("prints nothing for a provenance without a revision", () => {
    expectUnknown(read(`${DIGEST}\n${SEALED.replace(`${REVISION},`, "")}`));
  });

  it("prints nothing for a malformed revision", () => {
    expectUnknown(read(`${DIGEST}\n${SEALED.replace(REVISION, `"revision": "${COMMIT}-dirty"`)}`));
    expectUnknown(
      read(`${DIGEST}\n${SEALED.replace(REVISION, `"revision": "${COMMIT.slice(0, 7)}"`)}`),
    );
  });

  it("prints nothing when the provenance names two commits", () => {
    const other = { "linux/amd64": JSON.parse(SEALED), "linux/arm64": JSON.parse(UNSEALED) };
    const json = JSON.stringify(other).replace(
      `"revision":"${COMMIT}"`,
      `"revision":"${"1".repeat(40)}"`,
    );
    expectUnknown(read(`${DIGEST}\n${json}`));
  });

  it("prints nothing for a malformed digest", () => {
    expectUnknown(read(`sha256:abc\n${SEALED}`));
  });

  it("prints nothing when the registry fails", () => {
    expectUnknown(read("ERROR: failed to authorize: 403 Forbidden\n", 1));
  });
});
