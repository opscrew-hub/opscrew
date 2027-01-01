// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in workflow tests.
// Feature 127: a deploy puts the app's decrypted files in their version's set on each server
// (T12705, FR-12707 to FR-12709). The scripts run in a real shell.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ENCRYPTION_TOOLS, type EncryptionTool } from "@opscrew/core";
import { CICD_HOSTS, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderEncryptedReader } from "../runtime/encrypted-reader";
import { DOCKER_READER, GPG, type Sealed, seal, secret } from "./__fixtures__/encrypted";
import { scalingPlan } from "./__fixtures__/scaling";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { encryptedReaderPath } from "./encrypted-env";
import {
  createdFilesPlace,
  fillCreatedFiles,
  forgetFilesCommands,
  hiddenByFilesCheck,
  openEncryptedFilesLines,
  putEncryptedFilesLines,
} from "./encrypted-files";
import { renderWorkflowFiles, switchCommands } from "./index";

const SECRET = "config/service.enc";
const MOUNT = "/app/config/service.json";
const HOSTS = ["github-actions", "gitlab-ci", "forgejo-actions", "gitea-actions"] as const;
const IMAGE = (digit: string) => `ghcr.io/acme/shop@sha256:${digit.repeat(64)}`;

function filesPlan(
  files: Record<string, string> = { [SECRET]: MOUNT },
  provider: DeployPlan["cicd"]["provider"] = "github-actions",
  base = testPlan(),
): DeployPlan {
  const { registry, workflowPath } = CICD_HOSTS[provider];
  return DeployPlanSchema.parse({
    ...base,
    cicd: { ...base.cicd, provider, registry, workflowPath: workflowPath([]) },
    environment: {
      ...base.environment,
      runner: "server",
      encryptedFiles: Object.entries(files).map(([file, mountPath]) => ({ file, mountPath })),
    },
  });
}

describe("the pipelines of a plan with encrypted files for the app (T12705)", () => {
  it.each(HOSTS)("%s opens them before it changes anything, then the compose file goes", (host) => {
    const plan = filesPlan(undefined, host);
    const text = renderWorkflowFiles(plan, testContext())
      .map(({ content }) => content)
      .join("\n");
    const opened = text.indexOf(`_opscrew_open_file '${SECRET}' ${MOUNT.slice(1)}`);
    const put = text.indexOf("cat <<'OPSCREW_PUT_FILES'");
    expect(opened).toBeGreaterThan(0);
    expect(put).toBeGreaterThan(opened);
    expect(text.indexOf("compose.yaml", put)).toBeGreaterThan(put);
    // The earlier versions' files are in the history.
    expect(text).toMatch(/fetch-depth: 0|GIT_DEPTH: "?0/);
    expect(text).toContain(encryptedReaderPath(plan));
  });

  it("starts a deploy when one of them changes", () => {
    const [workflow] = renderWorkflowFiles(filesPlan(), testContext());
    expect(workflow?.content).toContain(`- "${SECRET}"`);
  });

  it("opens and puts them for every server that runs a copy or a worker of the app", () => {
    const plan = filesPlan(undefined, "github-actions", {
      ...scalingPlan({ scaled: false }),
      environment: testPlan().environment,
    });
    const text = renderWorkflowFiles(plan, testContext())
      .map(({ content }) => content)
      .join("\n");
    const count = (part: string) => text.split(part).length - 1;
    // The app's server, and web-2 and w-2, each once before the switch and once with it.
    expect(count("_opscrew_open_file '")).toBe(count("cat <<'OPSCREW_PUT_FILES'"));
    expect(count("_opscrew_open_file '")).toBeGreaterThanOrEqual(3);
  });

  it("does none of it without the setting (SC-12706)", () => {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: { ...base.environment, runner: "server", encryptedEnvFile: ".env.production" },
    });
    const text = [
      ...renderWorkflowFiles(plan, testContext()).map(({ content }) => content),
      ...switchCommands(plan, []),
    ].join("\n");
    expect(text).not.toMatch(
      /OPSCREW_PUT_FILES|_opscrew_open_file|\.files\/|docker create --entrypoint/,
    );
    expect(hiddenByFilesCheck(plan)).toEqual([]);
    expect(forgetFilesCommands(plan)).toEqual([]);
  });
});

const posix = (path: string) => path.replaceAll("\\", "/");

// The folder of a set has the digest's `:` in its name, which Windows refuses.
const skips = !shWorks() || process.platform === "win32";

describe.skipIf(skips)("the files on a server (T12705)", () => {
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  /** A runner with a repository, and a server's folder of the app on the same machine. */
  function machine(files?: Record<string, string>) {
    const work = mkdtempSync(join(tmpdir(), "opscrew-enc-files-"));
    folders.push(work);
    const [repo, sops, app] = [join(work, "repo"), join(work, "sops"), join(work, "app dir")];
    for (const folder of [repo, sops, app]) mkdirSync(folder);
    let plan = filesPlan(files);
    write(join(repo, encryptedReaderPath(plan)), renderEncryptedReader());
    fakeBin(work, { docker: DOCKER_READER, gpg: GPG, gpgconf: "#!/bin/sh\nexit 0" });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          ...["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false"],
          ...args,
        ],
        { cwd: repo, encoding: "utf8" },
      ).trim();
    git("init", "-q");
    const commit = (sealed: Record<string, Sealed>) => {
      for (const [file, one] of Object.entries(sealed)) {
        one.addKey(sops, work);
        write(join(repo, file), one.content);
      }
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", "files");
      return git("rev-parse", "HEAD");
    };
    const deploy = (
      commitId: string,
      image: string,
      o: { mode?: "deploy" | "rollback"; cut?: number } = {},
    ) => {
      const put = putEncryptedFilesLines(
        plan,
        `"${posix(app)}"`,
        '"$IMAGE"',
        // The connection that is lost before all of it is there.
        (command) => (o.cut === undefined ? command : `head -c ${o.cut} | ${command}`),
        (line) => line,
      );
      const { status, output } = runSh(
        [
          "set -euo pipefail",
          `cd '${posix(repo)}'`,
          ...openEncryptedFilesLines(plan, { from: "tag" }, posix(sops)),
          ...put,
        ],
        [],
        {
          WORK: work,
          MODE: o.mode ?? "deploy",
          TAG: `ghcr.io/acme/shop:${commitId}`,
          IMAGE: image,
        },
        "bash",
      );
      return { status, output };
    };
    const inSet = (image: string, mount = MOUNT) => {
      const file = join(app, ".files", image, mount.slice(1));
      return existsSync(file) ? readFileSync(file) : undefined;
    };
    /** Each file under the sets, with its content. */
    const everything = () => {
      const top = join(app, ".files");
      if (!existsSync(top)) return {};
      return Object.fromEntries(
        (readdirSync(top, { recursive: true }) as string[])
          .filter((file) => statSync(join(top, file)).isFile())
          .map((file) => [posix(file), readFileSync(join(top, file), "latin1")]),
      );
    };
    const list = (next: Record<string, string>) => {
      plan = filesPlan(next);
    };
    return {
      work,
      repo,
      sops,
      app,
      git,
      commit,
      deploy,
      inSet,
      everything,
      list,
      plan: () => plan,
    };
  }

  const tools = (Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[]).filter(
    (tool) => ENCRYPTION_TOOLS[tool].anyFile && ENCRYPTION_TOOLS[tool].opensWith !== "sops",
  );

  it.each(tools)("has a file of %s as it was, and prints none of it", async (tool) => {
    const file = tool === "git-secret" ? `${SECRET}.secret` : SECRET;
    const made = machine({ [file]: MOUNT });
    const token = secret(`${tool}-file`);
    const text = `{\n  "token": "${token}",\n  "line": "a\\nb"\n}\n\n`;
    const commit = made.commit({ [file]: await seal(tool, text) });
    const { status, output } = made.deploy(commit, IMAGE("a"));
    expect(status, output).toBe(0);
    expect(made.inSet(IMAGE("a"))?.toString()).toBe(text);
    expect(output).not.toContain(token);
    const set = join(made.app, ".files");
    expect(statSync(set).mode & 0o777).toBe(0o700);
    expect(statSync(join(set, IMAGE("a"), MOUNT.slice(1))).mode & 0o777).toBe(0o444);
    expect(existsSync(join(made.app, ".files.new"))).toBe(false);
  });

  it("keeps each version's own set: a deploy and a rollback never change another's", async () => {
    const made = machine();
    const one = made.commit({ [SECRET]: await seal("age", "one") });
    const two = made.commit({ [SECRET]: await seal("git-crypt", "two") });
    expect(made.deploy(one, IMAGE("a")).status).toBe(0);
    writeFileSync(join(made.app, ".env"), `APP_IMAGE=${IMAGE("a")}\n`);
    expect(made.deploy(two, IMAGE("b")).status).toBe(0);
    expect(made.inSet(IMAGE("a"))?.toString()).toBe("one");
    expect(made.inSet(IMAGE("b"))?.toString()).toBe("two");
    // The checkout has the newest one; a rollback reads its version's commit.
    expect(made.deploy(one, IMAGE("a"), { mode: "rollback" }).status).toBe(0);
    expect(made.inSet(IMAGE("a"))?.toString()).toBe("one");
  });

  it("leaves the server as it is when the files don't arrive whole", async () => {
    const made = machine();
    const one = made.commit({ [SECRET]: await seal("git-crypt", "one") });
    const two = made.commit({ [SECRET]: await seal("git-crypt", "two", "2") });
    expect(made.deploy(one, IMAGE("a")).status).toBe(0);
    const before = made.everything();
    // In the program, in the middle of the file, and right before the end of the list.
    for (const cut of [500, -24, -18]) {
      const { status, output } = made.deploy(two, IMAGE("b"), { cut });
      expect(status, output).not.toBe(0);
      expect(made.everything()).toEqual(before);
    }
    expect(made.deploy(two, IMAGE("b")).status).toBe(0);
  });

  it("goes on after a run that was cut off with a file half in its place", async () => {
    const made = machine();
    const commit = made.commit({ [SECRET]: await seal("git-crypt", "one") });
    fakeBin(made.work, { mv: '#!/bin/sh\nkill -9 "$PPID"' });
    expect(made.deploy(commit, IMAGE("a")).status).not.toBe(0);
    expect(made.inSet(IMAGE("a"))).toBeUndefined();
    rmSync(join(made.work, "bin", "mv"));
    const left = Object.keys(made.everything()).length;
    const { status, output } = made.deploy(commit, IMAGE("a"));
    expect(status, output).toBe(0);
    expect(made.inSet(IMAGE("a"))?.toString()).toBe("one");
    // The file and the set's list, which was there: what the first run left became the file.
    expect(Object.keys(made.everything())).toHaveLength(left);
  });

  it("takes a path that looks like one of its own files", async () => {
    const mounts = {
      "a.enc": "/app/key.new",
      "b.enc": "/app/key",
      "c.enc": "/.list",
      "d.enc": "/.list.new",
      "e.enc": "/new",
    };
    const made = machine(mounts);
    const sealed: Record<string, Sealed> = {};
    for (const [at, file] of Object.keys(mounts).entries()) {
      sealed[file] = await seal("git-crypt", `text of ${file}`, String(at));
    }
    const commit = made.commit(sealed);
    // The second time every file is there already.
    for (const _ of [1, 2]) {
      const { status, output } = made.deploy(commit, IMAGE("a"));
      expect(status, output).toBe(0);
      for (const [file, mount] of Object.entries(mounts)) {
        expect(made.inSet(IMAGE("a"), mount)?.toString(), mount).toBe(`text of ${file}`);
      }
    }
  });

  it("gives the version before a file the plan has added, so that a rollback can start", async () => {
    const made = machine();
    const first = made.commit({ [SECRET]: await seal("git-crypt", "one") });
    expect(made.deploy(first, IMAGE("a")).status).toBe(0);
    writeFileSync(join(made.app, ".env"), `APP_IMAGE=${IMAGE("a")}\n`);
    const added = "/app/config/more.json";
    made.list({ [SECRET]: MOUNT, "more.enc": added });
    const second = made.commit({
      [SECRET]: await seal("git-crypt", "two", "2"),
      "more.enc": await seal("git-crypt", "more", "3"),
    });
    const { status, output } = made.deploy(second, IMAGE("b"));
    expect(status, output).toBe(0);
    expect(made.inSet(IMAGE("a"))?.toString()).toBe("one");
    expect(made.inSet(IMAGE("a"), added)?.toString()).toBe("more");
  });

  it("stops before anything changes for a link, a missing file, or a plain one", async () => {
    const made = machine();
    const good = made.commit({ [SECRET]: await seal("age", "one") });
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: made.repo,
      input: "../elsewhere",
      encoding: "utf8",
    }).trim();
    made.git("update-index", "--add", "--cacheinfo", `120000,${blob},${SECRET}`);
    made.git("commit", "-q", "-m", "link");
    const link = made.deploy(made.git("rev-parse", "HEAD"), IMAGE("b"));
    expect(link.status).toBe(1);
    expect(link.output).toContain("a folder or a symbolic link leads there, so nothing changed");

    made.git("rm", "-q", "--cached", SECRET);
    made.git("commit", "-q", "-m", "gone");
    const gone = made.git("rev-parse", "HEAD");
    expect(made.deploy(gone, IMAGE("b")).output).toContain(`has no file ${SECRET}`);
    const back = made.deploy(gone, IMAGE("b"), { mode: "rollback" });
    expect(back.output).toContain("Roll back to one built after that file was added");

    const plain = secret("plain-file");
    write(join(made.repo, SECRET), plain);
    made.git("add", "-A");
    made.git("commit", "-q", "-m", "plain");
    const shown = made.deploy(made.git("rev-parse", "HEAD"), IMAGE("b"));
    expect(shown.status).toBe(1);
    expect(shown.output).toContain("isn't encrypted with a tool OpsCrew can open");
    expect(shown.output).not.toContain(plain);
    expect(made.everything()).toEqual({});
    expect(made.deploy(good, IMAGE("a")).status).toBe(0);
  });

  /** Runs lines of a start script in the app's folder, with a `docker` of its own. */
  const onServer = (
    made: ReturnType<typeof machine>,
    lines: readonly string[],
    docker: string,
    image = IMAGE("a"),
  ) => {
    write(join(made.work, "bin", "docker"), `#!/bin/sh\n${docker}\n`);
    return runSh(["set -eu", `cd '${posix(made.app)}'`, ...lines], [], {
      WORK: made.work,
      APP_IMAGE: image,
    });
  };

  it("stops when a file would hide one of the image's own, but not its encrypted self", async () => {
    const made = machine();
    const sealed = await seal("age", "one");
    const commit = made.commit({ [SECRET]: sealed });
    expect(made.deploy(commit, IMAGE("a")).status).toBe(0);
    const image = join(made.work, "image");
    const file = join(image, MOUNT.slice(1));
    const docker = [
      'case "$1" in',
      "  create) echo probe ;;",
      '  rm) echo "$*" > "$WORK/removed" ;;',
      `  cp) at="$WORK/image/\${2#probe:/}"; [ -e "$at" ] || exit 1; tar -cf - -C "$(dirname "$at")" "$(basename "$at")" ;;`,
      "esac",
    ].join("\n");
    const check = () => onServer(made, hiddenByFilesCheck(made.plan()), docker);
    expect(check().status).toBe(0);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, sealed.content);
    expect(check().status).toBe(0);
    writeFileSync(file, "the app's own");
    const hides = check();
    expect(hides.status).toBe(1);
    expect(hides.output).toContain(`something of its own at ${MOUNT}`);
    expect(readFileSync(join(made.work, "removed"), "utf8")).toContain("rm -v probe");
    rmSync(file);
    mkdirSync(file);
    expect(check().status).toBe(1);
  });

  it("forgets the files of a version whose image went, never those of the running one", async () => {
    const made = machine();
    const commit = made.commit({ [SECRET]: await seal("age", "one") });
    for (const digit of ["a", "b", "c", "d"]) made.deploy(commit, IMAGE(digit));
    writeFileSync(join(made.app, ".env"), `APP_IMAGE=${IMAGE("c")}\n`);
    writeFileSync(join(made.app, ".env.previous"), `APP_IMAGE=${IMAGE("d")}\n`);
    const left = () => ["a", "b", "c", "d"].filter((digit) => made.inSet(IMAGE(digit)));
    const forget = (docker: string) =>
      onServer(made, forgetFilesCommands(made.plan()), docker).status;
    // Docker doesn't answer: nobody knows which images are there.
    expect(forget("exit 1")).toBe(0);
    expect(left()).toEqual(["a", "b", "c", "d"]);
    expect(forget(`case "$*" in version | *"${IMAGE("a")}"*) exit 0 ;; *) exit 1 ;; esac`)).toBe(0);
    expect(left()).toEqual(["a", "c", "d"]);
  });

  it("gives a created server the files in its start script, and replaces them there", async () => {
    const made = machine();
    const one = made.commit({ [SECRET]: await seal("age", "one") });
    const two = made.commit({ [SECRET]: await seal("git-crypt", "two") });
    made.deploy(one, IMAGE("a"));
    made.deploy(two, IMAGE("b"));
    const start = ["set -eu", 'export APP_IMAGE="$1"', ...createdFilesPlace(made.plan())];
    write(join(made.app, "mailer.start.sh"), `${start.join("\n")}\n`);
    const created = join(made.work, "created");
    mkdirSync(created);
    for (const [digit, text] of [
      ["a", "one"],
      ["b", "two"],
    ] as const) {
      const filled = onServer(
        made,
        fillCreatedFiles(made.plan(), ["mailer.start.sh"]),
        "exit 0",
        IMAGE(digit),
      );
      expect(filled.status, filled.output).toBe(0);
      const script = readFileSync(join(made.app, "mailer.start.sh"), "utf8");
      const run = runSh([`cd '${posix(created)}'`, script], [IMAGE(digit)], { WORK: made.work });
      expect(run.status, run.output).toBe(0);
      expect(readFileSync(join(created, ".files", IMAGE(digit), MOUNT.slice(1)), "utf8")).toBe(
        text,
      );
    }
    expect(existsSync(join(made.app, ".files.created"))).toBe(false);
  });
});
