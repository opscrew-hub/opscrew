import { spawnSync } from "node:child_process";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { storedDeployValues } from "../workflow";
import { withBuild } from "../workflow/__fixtures__/plans";
import { shWorks } from "../workflow/__fixtures__/sh";
import { NOT_SCANNED, releaseBuild } from "./build";
import { renderReleaseScript } from "./index";
import {
  type ReleaseRun,
  releaseFactsScript,
  releaseFollowScript,
  releaseRepositoryScript,
  releaseSeenScript,
  releaseStartScript,
  VALUES_END,
} from "./run";

const COMMIT = "c".repeat(40);
const run = (image: ReleaseRun["image"]): ReleaseRun => ({
  id: "abcdefgh",
  commit: COMMIT,
  scriptSha256: "d".repeat(64),
  image,
});

/** `plan`, released by its user. */
function released(plan: DeployPlan, app: Partial<DeployPlan["app"]> = {}): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, ...app },
    environment: { deploySource: { from: "main" }, runner: "none", secrets: "server" },
  });
}

const plan = released(testPlan());
const withSecret = released(testPlan(), {
  env: [
    ...testPlan().app.env,
    { name: "NPM_TOKEN", source: "user", secret: true, buildSecret: true },
  ] as DeployPlan["app"]["env"],
});

describe("the build of a release on the server", () => {
  const start = releaseStartScript(plan, run({ memoryMb: 1536 }));

  it("runs in a pinned builder with the limit, which goes with the build however it ends", () => {
    expect(start).toContain(
      `docker buildx create --name opscrew-release-shop --driver docker-container --driver-opt image=${IMAGES.buildkit.ref} --driver-opt memory=1536m --driver-opt memory-swap=1536m`,
    );
    const lines = start.split("\n");
    const builds = lines.findIndex((line) => line.includes("docker buildx build "));
    const removals = lines.flatMap((line, at) =>
      line.startsWith("docker buildx rm ") ? [at] : [],
    );
    expect(removals.some((at) => at < builds)).toBe(true);
    // After the build's own subshell, which a failure leaves.
    expect(removals.at(-1)).toBeGreaterThan(lines.indexOf("_code=$?"));
    expect(start).toContain('if [ "${_free:-0}" -lt 2048 ]');
  });

  it("builds the commit's files for the server's CPU, and says the commit", () => {
    expect(start).toContain(`git read-tree ${COMMIT} && git checkout-index --all --force`);
    expect(start).toContain("--platform linux/amd64");
    expect(start).toContain(`--label dev.opscrew.commit=${COMMIT}`);
    expect(start).toContain("--provenance=false");
    const arm = released(testPlan({ provider: "own", arch: "arm64" }));
    expect(releaseBuild(arm, COMMIT).platform).toBe("linux/arm64");
  });

  it("gives the build none of the deploy's secrets, and its own only as mounts", () => {
    const ctx = testContext();
    const deploy = storedDeployValues(plan, ctx).map(({ name }) => name);
    expect(deploy).toContain("OPSCREW_APP_ENV");
    for (const name of deploy) expect(start).not.toContain(name);
    expect(start).not.toContain(".deploy-secrets");

    expect(storedDeployValues(withSecret, ctx).map(({ name }) => name)).toContain(
      "OPSCREW_BUILD_SECRETS",
    );
    const script = releaseStartScript(withSecret, run({ memoryMb: 2048 }));
    expect(script).toContain('$store/OPSCREW_BUILD_SECRETS"');
    expect(script).toContain('--secret "id=$secret_key,src=$BUILD_SECRETS_DIR/$secret_key"');
    for (const name of deploy) expect(script).not.toContain(name);
    // The deploy itself doesn't read them.
    expect(renderReleaseScript(withSecret, ctx).content).not.toContain("BUILD_SECRETS");
  });

  it("scans the image as a pipeline does, without Docker's socket, or says that it didn't", () => {
    expect(start).toMatch(
      /docker run --rm --memory 1536m -v "\$SCAN_DIR:\/scan:ro" aquasec\/trivy/,
    );
    expect(start).not.toContain("docker.sock");
    const off = DeployPlanSchema.parse({
      ...plan,
      security: { ...plan.security, imageScan: false },
    });
    const script = releaseStartScript(off, run({ memoryMb: 1536 }));
    expect(script).not.toContain("trivy");
    expect(script).toContain(NOT_SCANNED);
  });

  it("adds to the user's own Dockerfile what a pipeline's seal adds", () => {
    const own = released(
      withBuild(
        { ...testPlan(), app: { ...testPlan().app, dockerfile: "docker/app.Dockerfile" } },
        "own-dockerfile",
        {
          language: "node",
          version: "22",
        },
      ),
    );
    const cron = DeployPlanSchema.parse({
      ...own,
      processes: {
        ...own.processes,
        cron: [{ name: "tidy", schedule: "0 * * * *", command: "echo tidy", enabled: true }],
      },
    });
    expect(releaseBuild(own, COMMIT).seal).toEqual([]);
    expect(releaseBuild(cron, COMMIT).seal.join("\n")).toContain("supercronic");
    expect(releaseStartScript(cron, run({ memoryMb: 1536 }))).toContain('>> "$_dockerfile"');
  });
});

describe("a release's run on the server", () => {
  const id = `sha256:${"e".repeat(64)}`;

  it("runs only the approved script, and an image sent there only under its own id", () => {
    const script = releaseStartScript(plan, run({ id }));
    const check = script.indexOf(`${"d".repeat(64)} 'opscrew/runtime/release.sh' | sha256sum -c -`);
    expect(check).toBeGreaterThan(0);
    expect(script.indexOf('release.sh\' deploy "$IMAGE_ID"')).toBeGreaterThan(check);
    expect(script).toContain(`IMAGE_ID=${id}`);
    expect(script).not.toContain("buildx");
  });

  it("starts nothing with values that didn't arrive in full", () => {
    const script = releaseStartScript(plan, run({ id }));
    expect(script.indexOf(VALUES_END)).toBeLessThan(script.indexOf("setsid sh"));
  });

  it("takes no value that could end a word in its scripts", () => {
    for (const bad of [{ id: "a; reboot" }, { commit: "HEAD" }, { scriptSha256: "x" }]) {
      expect(() => releaseStartScript(plan, { ...run({ id }), ...bad })).toThrow("unexpected form");
    }
    expect(() => releaseStartScript(plan, run({ id: "latest" }))).toThrow("unexpected form");
    expect(() => releaseFollowScript(plan, "$(id)")).toThrow("unexpected form");
  });

  it.skipIf(!shWorks())("is valid shell", () => {
    for (const script of [
      releaseFactsScript(plan),
      releaseRepositoryScript(plan, "sha1"),
      releaseStartScript(withSecret, run({ memoryMb: 2048 })),
      releaseStartScript(plan, run({ id })),
      releaseFollowScript(plan, "abcdefgh", 12),
      releaseSeenScript(plan, "abcdefgh"),
    ]) {
      const parsed = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
      expect(parsed.stderr).toBe("");
      // The run itself is text to the script that starts it.
      const inner = /<< 'OPSCREW_RELEASE'\n([\s\S]*?)\nOPSCREW_RELEASE\n/.exec(script)?.[1];
      if (inner !== undefined) {
        expect(spawnSync("sh", ["-n"], { input: inner, encoding: "utf8" }).stderr).toBe("");
      }
    }
  });
});
