import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { storedDeployValues } from "../workflow";
import { withBuild } from "../workflow/__fixtures__/plans";
import { shWorks } from "../workflow/__fixtures__/sh";
import { buildPathLines, buildTag, loadImageCommand, NOT_SCANNED, releaseBuild } from "./build";
import { renderReleaseScript } from "./index";
import {
  commitFilesLines,
  noteDeployedScript,
  type ReleaseRun,
  releaseCleanScript,
  releasedFileScript,
  releaseFactsScript,
  releaseFollowScript,
  releaseRepositoryScript,
  releaseSeenScript,
  releaseStartScript,
  releaseVersionsScript,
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

const start = releaseStartScript(plan, run({ memoryMb: 1536 }));

describe("the build of a release on the server", () => {
  it("runs in a pinned builder with the limit, which goes with the build however it ends", () => {
    expect(start).toContain(
      `docker buildx create --name opscrew-release-shop --driver docker-container --driver-opt image=${IMAGES.buildkit.ref} --driver-opt memory=1536m --driver-opt memory-swap=1536m`,
    );
    const lines = start.split("\n");
    const builds = lines.findIndex((line) => line.includes("docker buildx build "));
    const removals = lines.flatMap((line, at) =>
      line.startsWith("docker buildx rm ") ? [at] : [],
    );
    // Nor does it start again with the server.
    expect(start).toContain("--bootstrap");
    expect(start).toContain(
      "docker update --restart=no buildx_buildkit_opscrew-release-shop0 > /dev/null",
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

/** Real programs and links, as on a server. */
const POSIX = process.platform !== "win32" && shWorks();

describe.skipIf(!POSIX)("the server's shell", () => {
  /** Runs `use` in a folder of its own. */
  function inFolder(use: (folder: string) => void): void {
    const folder = mkdtempSync(join(tmpdir(), "opscrew-release-build-test-"));
    try {
      use(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  const sh = (lines: readonly string[], cwd: string, env: Record<string, string> = {}) =>
    spawnSync("sh", ["-s"], {
      cwd,
      env: { ...process.env, ...env },
      input: ["set -eu", 'stop() { echo "$1" >&2; exit 1; }', ...lines, ""].join("\n"),
      encoding: "utf8",
    });

  it("refuses a Dockerfile or a build folder that is a link out of the commit", () => {
    inFolder((folder) => {
      const commit = join(folder, "files");
      mkdirSync(join(commit, "app"), { recursive: true });
      writeFileSync(join(folder, "secret"), "x");
      writeFileSync(join(commit, "Dockerfile"), "FROM busybox\n");
      symlinkSync("Dockerfile", join(commit, "Inside"));
      symlinkSync("../secret", join(commit, "Outside"));
      symlinkSync("../..", join(commit, "app", "up"));
      symlinkSync(folder, join(commit, "away"));
      const check = (app: Partial<DeployPlan["app"]>) =>
        sh(buildPathLines({ app: { ...plan.app, ...app } }), commit);
      expect(check({ dockerfile: "Dockerfile", buildContext: "." }).stderr).toBe("");
      expect(check({ dockerfile: "Inside", buildContext: "app" }).status).toBe(0);
      for (const app of [
        { dockerfile: "Outside" },
        { dockerfile: "gone/Dockerfile" },
        { buildContext: "app/up" },
        { buildContext: "away" },
      ]) {
        const refused = check({ dockerfile: "Dockerfile", buildContext: ".", ...app });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("is a link out of the commit, or is missing in it");
      }
      expect(check({ dockerfile: "app", buildContext: "." }).stderr).toContain("has no app");
    });
  });

  it("takes the deployment files as the commit has them, whatever .gitattributes says", () => {
    inFolder((folder) => {
      const env = {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "a",
        GIT_AUTHOR_EMAIL: "a@example.com",
        GIT_COMMITTER_NAME: "a",
        GIT_COMMITTER_EMAIL: "a@example.com",
      };
      const source = join(folder, "source");
      const script = "#!/bin/sh\n# $Id$\necho one\n";
      mkdirSync(join(source, "opscrew/runtime"), { recursive: true });
      mkdirSync(join(folder, "run/files"), { recursive: true });
      writeFileSync(join(source, ".gitattributes"), "* text eol=crlf ident\n");
      writeFileSync(join(source, "opscrew/runtime/release.sh"), script);
      writeFileSync(join(source, "app.txt"), "one\n");
      const made = sh(
        ["git init -q", "git add -A", "git commit -q -m one", "git rev-parse HEAD"],
        source,
        env,
      );
      const commit = made.stdout.trim();
      const files = join(folder, "run/files");
      const written = sh(
        [
          `run=${join(folder, "run")}`,
          'files="$run/files"',
          ...commitFilesLines(join(source, ".git"), commit),
        ],
        files,
        env,
      );
      expect(written.stderr).toBe("");
      expect(readFileSync(join(files, "opscrew/runtime/release.sh"), "utf8")).toBe(script);
      // The app's own files are as a pipeline's checkout has them.
      expect(readFileSync(join(files, "app.txt"), "utf8")).toBe("one\r\n");
    });
  });

  it("hides the lines of the build's secrets in its log", () => {
    const script = releaseStartScript(withSecret, run({ memoryMb: 2048 }));
    const lines = /^hide_secrets\(\) \{\n[\s\S]*?^_newline='\n'$/m.exec(script)?.[0] ?? "";
    expect(script).toContain("2>&1 | hide_secrets");
    expect(start).not.toContain("hide_secrets");
    inFolder((folder) => {
      const value = ["a*b c", "x".repeat(20), "abc"].join("\r\n");
      writeFileSync(join(folder, "NPM_TOKEN"), value);
      // Part of it is another secret.
      writeFileSync(join(folder, "A_SHORT_ONE"), "xxxx\n");
      const log = `1 a*b c a*b c.\n2 \\n %s ${"x".repeat(25)}\n  3 abc aXb c\n4 end`;
      const shown = sh(
        [...lines.split("\n"), `BUILD_SECRETS_DIR=${folder}`, 'printf "%s" "$LOG" | hide_secrets'],
        folder,
        { LOG: log },
      );
      expect(shown.stderr).toBe("");
      // A line of three characters would hide parts of every other one.
      expect(shown.stdout).toBe("1 *** ***.\n2 \\n %s ******x\n  3 abc aXb c\n4 end\n");
    });
  });

  it("notes the image of a release that succeeded, and removes a failed one that never did", () => {
    const script = releaseStartScript(plan, run({ id: `sha256:${"e".repeat(64)}` }));
    const from = script.indexOf('if [ -s "$run/image" ]; then');
    const lines = script.slice(from, script.indexOf("cd / && rm -rf"));
    inFolder((folder) => {
      const named = (digit: string) => `localhost/opscrew/shop:sha256-${digit.repeat(64)}`;
      writeFileSync(join(folder, ".env"), `APP_IMAGE=${named("2")}\n`);
      mkdirSync(join(folder, ".opscrew-release"));
      const ended = (digit: string, code: number) => {
        writeFileSync(join(folder, "image"), `${named(digit)}\n`);
        const result = sh(
          [
            `run=${folder}; _code=${code}`,
            'docker() { echo "$@" > "$run/removed"; }',
            "git() { :; }; _ran= _start=1",
            ": > $run/removed",
            lines.replaceAll("/srv/apps/shop", folder),
            'cat "$run/removed"',
          ],
          folder,
          {},
        );
        expect(result.stderr).toBe("");
        return result.stdout;
      };
      for (const digit of ["1", "2", "1"]) expect(ended(digit, 0)).toBe("");
      const released = () => readFileSync(join(folder, ".opscrew-release/released"), "utf8");
      const list = ["1", "2"].map((digit) => `sha256:${digit.repeat(64)}\n`).join("");
      expect(released()).toBe(list);
      // It ran once, so a later release may go back to it.
      expect(ended("1", 1)).toBe("");
      expect(ended("2", 1)).toBe("");
      expect(ended("3", 1)).toBe(`image rm ${named("3")}\n`);
      expect(released()).toBe(list);
    });
  });

  it("knows the commit a pipeline deployed from the note, while that image is the running one", () => {
    inFolder((folder) => {
      const shell = (script: string) => {
        const lines = ["docker() { :; }", "flock() { :; }", script];
        const result = sh(
          lines.map((line) => line.replaceAll("/srv/apps/shop", ".")),
          folder,
          {},
        );
        return result.stdout.split("\n");
      };
      const image = "registry.example.com/shop@sha256:x";
      writeFileSync(join(folder, ".env"), `APP_IMAGE=${image}\n`);
      expect(shell(releaseFactsScript(plan))).toContain("running=");
      shell(noteDeployedScript(plan, image, COMMIT));
      expect(shell(releaseFactsScript(plan))).toContain(`running=${COMMIT}`);
      // Another deploy since: the note says nothing of its image.
      writeFileSync(join(folder, ".env"), "APP_IMAGE=registry.example.com/shop@sha256:y\n");
      expect(shell(releaseFactsScript(plan))).toContain("running=");
      expect(shell(releaseFactsScript(plan))).toContain("started=");

      // After releases: how the running version was started, and when the last run ended.
      const id = (digit: string) => `sha256:${digit.repeat(64)}`;
      writeFileSync(
        join(folder, ".opscrew-release/history"),
        `1800000000 release ${id("1")} ${COMMIT}\n1800000100 rollback ${id("2")} -\n`,
      );
      mkdirSync(join(folder, ".opscrew-release/run"), { recursive: true });
      writeFileSync(join(folder, ".opscrew-release/run/id"), "0123456789abcdef\n");
      writeFileSync(join(folder, ".opscrew-release/run/result"), "1\n");
      utimesSync(join(folder, ".opscrew-release/run/result"), 1_800_000_200, 1_800_000_200);
      const facts = shell(releaseFactsScript(plan));
      expect(facts).toContain(`started=1800000100 rollback ${id("2")}`);
      expect(facts).toContain("runAt=1800000200");
    });
    expect(() => noteDeployedScript(plan, "image", "HEAD; reboot")).toThrow("not a commit");
  });

  it("notes each version that started, and the commit whose files run, for a rollback", () => {
    inFolder((folder) => {
      const id = (digit: string) => `sha256:${digit.repeat(64)}`;
      const git = (...args: string[]) => {
        const who = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
        const result = spawnSync("git", [...who, ...args], { cwd: folder, encoding: "utf8" });
        expect(result.stderr).toBe("");
        return result.stdout.trim();
      };
      const commit = (script: string, subject: string) => {
        mkdirSync(join(folder, "opscrew/runtime"), { recursive: true });
        writeFileSync(join(folder, "opscrew/runtime/release.sh"), script);
        git("add", "opscrew");
        git("commit", "-q", "-m", subject);
        return git("rev-parse", "HEAD");
      };
      git("init", "-q");
      git("config", "core.autocrlf", "false");
      const old = commit("echo old\n", "A pipeline's");
      const one = commit("echo one\n", "One | and a half");
      const two = commit("echo two\n", "Two");
      mkdirSync(join(folder, ".opscrew-release"));
      git("clone", "-q", "--bare", ".", ".opscrew-release/repo.git");
      /** What the server's Docker says: each image's commit, and that one of them is gone. */
      const docker = [
        "docker() {",
        '  case "$*" in',
        `    *Created*" ${id("1")}") return 1 ;;`,
        "    *Created*) echo 2027-01-02T03:04:05Z ;;",
        "    *Labels*hostile*) cat label ;;",
        `    *hostile*) echo "${id("5")}" ;;`,
        // A GitHub workflow's image has no label with its commit.
        `    *Labels*registry*) echo "${id("1")} " ;;`,
        `    *registry*) echo "${id("1")}" ;;`,
        '    *) _last="${*##*sha256-}"; echo "sha256:$_last" ;;',
        "  esac",
        "}",
      ];
      const shell = (lines: string[]) => {
        const result = sh(
          ["run=.", ...docker, ...lines].map((line) => line.replaceAll("/srv/apps/shop", ".")),
          folder,
          {},
        );
        expect(result.stderr).toBe("");
        return result.stdout;
      };
      const starts = (release: ReleaseRun, digit: string) => {
        const script = releaseStartScript(plan, release);
        const before = script.slice(script.indexOf("is_commit()"), script.indexOf("\n(\n"));
        const after = script.slice(
          script.indexOf('if [ -s "$run/image" ]; then'),
          script.indexOf("cd / && rm -rf"),
        );
        const image = `localhost/opscrew/shop:sha256-${digit.repeat(64)}`;
        shell([before, `echo ${image} > "$run/image"`, "_code=0", after]);
        writeFileSync(join(folder, ".env"), `APP_IMAGE=${image}\n`);
      };
      const versions = () =>
        shell([releaseVersionsScript(plan)])
          .split("\n")
          .slice(0, -1);

      const pipelines = "registry.example.com/shop@sha256:x";
      writeFileSync(join(folder, ".env"), `APP_IMAGE=${pipelines}\n`);
      shell([noteDeployedScript(plan, pipelines, old)]);
      // Nothing was released yet, so nothing says whose files run.
      expect(versions()).toEqual([`running=${id("1")}`]);
      starts({ ...run({ id: id("2") }), commit: one }, "2");
      starts({ ...run({ id: id("3") }), commit: two }, "3");
      const back: ReleaseRun["start"] = { what: "rollback", commit: one };
      starts({ ...run({ id: id("2") }), commit: two, start: back }, "2");
      const sum = spawnSync("sha256sum", { input: "echo two\n", encoding: "utf8" }).stdout;
      // The version gone back to keeps its place, so the next one back is the one before it.
      expect(versions().map((line) => line.replace(/ \d{10} /, " "))).toEqual([
        `running=${id("2")}`,
        `files=${two}`,
        `script=${sum.slice(0, 64)}`,
        `version=${id("3")} release ${two} 2027-01-02T03:04:05Z Two`,
        `version=${id("2")} release ${one} 2027-01-02T03:04:05Z One | and a half`,
        `version=${id("1")} before ${old} - A pipeline's`,
      ]);
      expect(shell([releasedFileScript(plan, one, "opscrew/runtime/release.sh")])).toBe(
        "echo one\n",
      );

      // A pipeline deployed since: the files kept here are an older version's, not the running one's.
      writeFileSync(join(folder, ".env"), `APP_IMAGE=${pipelines}\n`);
      const since = versions();
      expect(since[0]).toBe(`running=${id("1")}`);
      expect(since.join("\n")).not.toMatch(/^(?:files|script)=/m);
      starts({ ...run({ id: id("4") }), commit: two }, "4");
      expect(versions()).toContain(`files=${two}`);

      // A label is its builder's own text, and dash's echo makes lines of its "\\n" (finding 31).
      const history = join(folder, ".opscrew-release/history");
      const kept = readFileSync(history, "utf8");
      const forged = `1 release ${id("9")} ${one}`;
      for (const label of [`${old}\\n${forged}`, `${old}\n${forged}`, "HEAD", "a".repeat(41)]) {
        writeFileSync(join(folder, "label"), `${label}\n`);
        writeFileSync(join(folder, ".env"), "APP_IMAGE=hostile.example/shop@sha256:x\n");
        expect(shell([releaseFactsScript(plan)])).toMatch(/^running=\nstarted=/m);
        writeFileSync(history, kept);
        starts({ ...run({ id: id("6") }), commit: two }, "6");
        const added = readFileSync(history, "utf8").slice(kept.length);
        // When it was noted comes first, when its run started last.
        expect(added.replace(/^\d{10} | \d{10}$/gm, "")).toBe(
          `before ${id("5")} -\nrelease ${id("6")} ${two}\n`,
        );
      }
    });
  });
});

describe("a release's run on the server", () => {
  const id = `sha256:${"e".repeat(64)}`;

  it("names each release's image apart until it has its own name", () => {
    expect(buildTag(plan, "abcdefgh")).toBe("localhost/opscrew-build/shop:abcdefgh");
    expect(start).toContain("--tag localhost/opscrew-build/shop:abcdefgh");
    expect(loadImageCommand(plan, "abcdefgh")).toContain("localhost/opscrew-build/shop:abcdefgh");
    expect(() => buildTag(plan, "a b")).toThrow("unexpected form");
  });

  it("removes what a run that was cut off left, before any run and when one is found", () => {
    const sent = releaseStartScript(plan, run({ id }));
    const builder = "docker buildx rm --force opscrew-release-shop ";
    expect(sent.indexOf(builder)).toBeGreaterThan(0);
    expect(sent.indexOf(builder)).toBeLessThan(sent.indexOf("Taking the files"));
    const clean = releaseCleanScript(plan);
    expect(clean).toContain("flock -n 5 || exit 0");
    expect(clean).toContain(builder);
    expect(clean).toContain("docker volume rm buildx_buildkit_opscrew-release-shop0_state");
    for (const name of ["files", "build", "values", "scan"]) {
      expect(clean).toContain(`/srv/apps/shop/.opscrew-release/run/${name}`);
    }
    expect(clean).not.toContain("run/result");
  });

  it("removes the image of a release that failed, unless the app runs it", () => {
    for (const script of [start, releaseStartScript(plan, run({ id }))]) {
      const removal = script.indexOf('docker image rm "$_image"');
      expect(removal).toBeGreaterThan(script.indexOf("_code=$?"));
      expect(script).toContain(
        'grep -qsxF "APP_IMAGE=$_image" /srv/apps/shop/.env /srv/apps/shop/.env.previous',
      );
    }
  });

  it("runs only the approved script, and an image sent there only under its own id", () => {
    const script = releaseStartScript(plan, run({ id }));
    const check = script.indexOf(`${"d".repeat(64)} 'opscrew/runtime/release.sh' | sha256sum -c -`);
    expect(check).toBeGreaterThan(0);
    expect(script.indexOf('release.sh\' deploy "$IMAGE_ID"')).toBeGreaterThan(check);
    expect(script).toContain(`IMAGE_ID=${id}`);
    expect(script).not.toContain("buildx build");
  });

  it("starts nothing with values that didn't arrive in full", () => {
    const script = releaseStartScript(plan, run({ id }));
    expect(script.indexOf(VALUES_END)).toBeLessThan(script.indexOf("setsid sh"));
  });

  it("starts an image of an earlier release without a build, as a rollback or again", () => {
    const earlier = {
      ...run({ id }),
      start: { what: "rollback", commit: "a".repeat(40) },
    } as const;
    const script = releaseStartScript(plan, earlier);
    expect(script).toContain('release.sh\' rollback "$IMAGE_ID"');
    expect(script).toContain("The server no longer has that version'\\''s image, so nothing");
    // The deployment files that run now, not the earlier version's.
    expect(script).toContain(`git read-tree ${COMMIT} && `);
    expect(script).toContain(
      `'%s\\n' ${"a".repeat(40)} > /srv/apps/shop/.opscrew-release/run/commit`,
    );
    expect(script).toContain("'%s\\n' rollback > /srv/apps/shop/.opscrew-release/run/what");
    expect(releaseStartScript(plan, { ...run({ id }), start: { what: "again" } })).toContain(
      'release.sh\' deploy "$IMAGE_ID"',
    );
    expect(() =>
      releaseStartScript(plan, { ...run({ memoryMb: 512 }), start: { what: "again" } }),
    ).toThrow("builds nothing");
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
      noteDeployedScript(plan, "registry.example.com/shop@sha256:x", COMMIT),
      releaseVersionsScript(plan),
      releasedFileScript(plan, COMMIT, "opscrew/plan.yaml"),
      releaseRepositoryScript(plan, "sha1"),
      releaseStartScript(withSecret, run({ memoryMb: 2048 })),
      releaseStartScript(plan, run({ id })),
      releaseStartScript(plan, { ...run({ id }), start: { what: "again", commit: COMMIT } }),
      releaseFollowScript(plan, "abcdefgh", 12),
      releaseSeenScript(plan, "abcdefgh"),
      releaseCleanScript(plan),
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
